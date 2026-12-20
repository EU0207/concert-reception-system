// ローカルAuth・RTDB専用の架空レビュー公演を通常SDKで用意する。

import { createFirebasePrincipals,ensureDeviceIdentity,setPreparedPersistence } from '/src/adapters/firebase/principals.ts';
import { createAuthorizationPort,createFirebasePerformanceDirectory } from '/src/adapters/firebase/authorization-port.ts';
import { ensureDeviceKey } from '/src/storage/device-vault.ts';
import { createLayout,createSection,numberInitial } from '/src/domain/seats/layout.ts';
import { planSharedDraft } from '/src/domain/seats/shared-draft.ts';
import { createSeatDraftStore } from '/src/storage/seat-drafts.ts';
import { createSeatDeliveryStore } from '/src/storage/seat-operation-delivery.ts';
import { createSeatOperationController,withSeatOperationOwnership } from '/src/storage/seat-operation-controller.ts';
import { signInFictionalGoogle } from './sdk-fixture.mjs';

const message=document.querySelector('#setup-message'),actions=document.querySelector('#setup-actions');

/** 架空情報のみを通常SDK経由で登録し、製品画面へ移動する。 */
async function prepare() {
  const config=await (await fetch('/app-config.json',{cache:'no-store'})).json();
  if(!import.meta.env.DEV || !['localhost','127.0.0.1'].includes(location.hostname) ||
      config.environmentType!=='evaluation-firebase' || config.firebase?.projectId!=='demo-concert-reception-product' ||
      String(import.meta.env.VITE_REVIEW_FIREBASE_AUTH_PORT)!=='9291' ||
      String(import.meta.env.VITE_REVIEW_FIREBASE_DATABASE_PORT)!=='9100') throw Error('LOCAL_REVIEW_REQUIRED');
  const principals=createFirebasePrincipals(config,9291);
  const owner=await signInFictionalGoogle(principals,{sub:config.environmentId,email:'review-'+config.environmentId+'@example.invalid'});
  const uid=owner.user.uid,deviceUid=await ensureDeviceIdentity(principals);
  const root='http://127.0.0.1:9100/environments/'+config.environmentId;
  const response=await fetch(root+'/administration/representativeUid.json?ns=demo-concert-reception-product-default-rtdb',{
    method:'PUT',headers:{authorization:'Bearer owner','content-type':'application/json'},body:JSON.stringify(uid)});
  if(!response.ok)throw Error('REVIEW_REPRESENTATIVE_REQUIRED');
  const directory=await createFirebasePerformanceDirectory(principals,config.environmentId,{emulatorDatabasePort:9100});
  const performanceId=crypto.randomUUID();
  await directory.create(performanceId,{performanceDate:'2099-10-10',venueName:'架空の音楽ホール',venueTimeZone:'Asia/Tokyo',
    name:'座席・発券 操作確認公演'});
  const scope={environmentId:config.environmentId,performanceId};
  const port=await createAuthorizationPort(principals,scope,{emulatorDatabasePort:9100});
  await port.registration.request();
  await port.registration.bindHuman();
  const device=await port.registration.approveInitialManagementDevice();
  await port.issueSession(Date.now()+12*60*60_000-60_000);
  await port.initializePerformanceControl();
  await port.initializePerformanceBusiness(1);
  const binding={...scope,humanUid:uid,deviceUid,storageEpoch:device.storageEpoch};
  await ensureDeviceKey(binding,true);
  const source=createSection(createLayout(scope),{name:'1階 ホール',rows:3,columns:6,axis:'horizontal',seatOrder:'forward',
    lines:[{name:'A'},{name:'B'},{name:'C'}]}).after;
  const section=source.sections[0].section;
  const firstLayout=numberInitial(source,section.sectionId,Object.fromEntries(section.cells.map(cell=>[cell.cellId,'seat']))).after;
  const secondLayout=createSection(firstLayout,{name:'2階 バルコニー',rows:2,columns:3,axis:'horizontal',seatOrder:'forward',
    lines:[{name:'D'},{name:'E'}]}).after;
  const secondSection=secondLayout.sections.find(model=>model.section.sectionId!==section.sectionId).section;
  const layout=numberInitial(secondLayout,secondSection.sectionId,Object.fromEntries(secondSection.cells.map(cell=>[cell.cellId,'seat']))).after;
  const basis=await port.sharedSeats.initialPublication.basis(),operationId=crypto.randomUUID();
  const plan=planSharedDraft({layout},basis,operationId,{});
  const versions={layoutRevision:0,assignmentRevision:0,ticketRevision:0,attendeeRevision:0,
    controlRevision:basis.sourceControlRevision,calendarRevision:basis.calendarRevision};
  const operations=createSeatDraftStore(binding,()=>{}),delivery=createSeatDeliveryStore(binding,()=>{});
  await operations.prepareSeatOperation({draftId:crypto.randomUUID(),baseVersions:versions,layout},0,
    {operationId,kind:'commit',expectedVersions:{...versions,roleRevision:1,deviceRevision:1},
      command:{...scope,eventRevision:basis.eventRevision,sharedPlan:plan}});
  const controller=createSeatOperationController({scope:binding,operations,delivery,transport:port.sharedSeats.initialPublication.transport,
    assertAuthorized(){},withOwnership:withSeatOperationOwnership});
  await controller.run(operationId,'send');
  const names=['架空太郎','架空花子','架空次郎','架空美咲','架空三郎','架空さくら','架空みどり','架空健'];
  const people=names.map(name=>({name,personId:crypto.randomUUID(),buyerId:crypto.randomUUID()}));
  const registration=await port.customers.registerBatch(crypto.randomUUID(),people,await port.customers.basis());
  // #230のExcel所属登録が未接続のため、架空テストにだけ承認済み所属形式を投入する。
  if(new URL(location.href).searchParams.has('groups')){
    const fixtures={};
    for(const [index,memberCount] of [3,2].entries()){
      const groupId=crypto.randomUUID(),members=people.slice(index===0?0:3,index===0?3:5).map(row=>row.personId);
      fixtures['event/groupInfo/'+groupId]={count:memberCount,importGroupLabel:'架空グループ '+(index+1),
        members:Object.fromEntries(members.map((id,n)=>['m'+n,id]))};
      fixtures['event/groupStates/'+groupId]={fixed:false,manualReason:'',revision:registration.resultRevision,lastOperationId:''};
      for(const personId of members)fixtures['event/people/'+personId+'/groupId']=groupId;
    }
    const seeded=await fetch(root+'/performances/'+performanceId+'.json?ns=demo-concert-reception-product-default-rtdb',{
      method:'PATCH',headers:{authorization:'Bearer owner','content-type':'application/json'},body:JSON.stringify(fixtures)});
    if(!seeded.ok)throw Error('GROUP_FIXTURE_REQUIRED');
  }
  await setPreparedPersistence(principals,true);
  port.dispose();
  location.replace('/#/events/'+performanceId+'/assignments');
}

prepare().catch(error=>{
  message.textContent='確認用公演を準備できませんでした。'+(error?.message??'UNKNOWN');
  const retry=document.createElement('button');retry.className='button secondary';retry.textContent='もう一度準備する';
  retry.onclick=()=>location.reload();actions.replaceChildren(retry);
});
