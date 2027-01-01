// 共通の画面部品を作る。文字列はHTMLとして解釈させず、textContentで設定する。

/** 指定したHTML要素を作り、必要に応じてクラスと表示文字列を設定する。 */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = '',
  text = '',
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);

  if (className) node.className = className;
  if (text) node.textContent = text;

  return node;
}

/** フォーム送信を起こさないボタンを作り、クリック時の処理を登録する。 */
export function button(
  label: string,
  onClick: () => void,
  className = 'button',
): HTMLButtonElement {
  const node = el('button', className, label);

  node.type = 'button';
  node.addEventListener('click', onClick);

  return node;
}

/** アイコンから開閉する、キーボードとタッチに対応した説明用ポップオーバーを作る。 */
export function helpPopover(label: string, titleText: string, content: HTMLElement, icon = '?') {
  const trigger = el('button', 'help-trigger');
  trigger.type = 'button';
  trigger.setAttribute('aria-label', label);
  const glyph = el('span', '', icon);
  glyph.setAttribute('aria-hidden', 'true');
  trigger.append(glyph);

  const help = el('section', 'help-popover');
  help.id = `help-${crypto.randomUUID()}`;
  const title = el('h3', '', titleText);
  title.id = `${help.id}-title`;
  help.setAttribute('popover', 'auto');
  help.setAttribute('aria-labelledby', title.id);
  trigger.setAttribute('popovertarget', help.id);
  help.append(title, content);
  return { trigger, help };
}

/** 一覧の行から操作を選ぶ、小さなポップオーバーを作る。 */
export function rowActionPopover(label:string, actions:HTMLButtonElement[], disabled=false) {
  const trigger=el('button','button secondary row-action-trigger','操作');
  trigger.type='button';
  trigger.setAttribute('aria-label',label);
  trigger.disabled=disabled;
  const arrow=el('span','row-action-arrow','▾');
  arrow.setAttribute('aria-hidden','true');
  trigger.append(arrow);

  const menu=el('section','row-action-popover');
  menu.id='row-actions-'+crypto.randomUUID();
  menu.setAttribute('popover','auto');
  menu.setAttribute('aria-label',label);
  trigger.setAttribute('popovertarget',menu.id);
  for(const action of actions){
    // 操作先のダイアログや画面描画より先にメニューを閉じる。
    action.addEventListener('click',()=>menu.hidePopover(),{capture:true});
    menu.append(action);
  }
  return {trigger,menu};
}

/** ボタンや操作リンクをまとめ、折り返しても共通の間隔を維持する。 */
export function actionGroup(...actions: HTMLElement[]): HTMLDivElement {
  const group = el('div', 'action-group');
  group.append(...actions);
  return group;
}

/** 発行済みリンクを何度でもコピーできるようにし、結果をボタンの近くに知らせる。 */
export function issuedLinkCopy(field: HTMLInputElement | HTMLTextAreaElement) {
  const guidance = el('p', 'muted', '閉じると、このリンクは再表示できません。');
  const status = el('p', 'muted link-copy-status');
  status.setAttribute('role', 'status');
  const copy = button('リンクをコピー', async () => {
    try {
      await navigator.clipboard.writeText(field.value);
      status.textContent = 'コピーしました。';
    } catch {
      field.focus();
      field.select();
      status.textContent = 'リンクを選択しました。手動でコピーしてください。';
    }
  });
  return { guidance, status, copy };
}

/** エラー文と該当入力を関連付け、解消時にこの案内だけを外す。 */
export function formError(title: string) {
  const element = el('div', 'form-error');
  element.id = `form-error-${crypto.randomUUID()}`;
  element.setAttribute('role', 'alert');
  let current = '', marked: HTMLElement[] = [];

  /** メッセージと対象が変わったときだけ表示を更新する。 */
  function show(text: string, fields: HTMLElement[] = []) {
    if (!text) fields = [];
    if (text === current && fields.length === marked.length && fields.every((field, index) => field === marked[index])) return;

    for (const field of marked) {
      const descriptions = (field.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(id => id && id !== element.id);
      if (descriptions.length) field.setAttribute('aria-describedby', descriptions.join(' '));
      else field.removeAttribute('aria-describedby');
      field.removeAttribute('aria-invalid');
      field.classList.remove('form-error-field');
    }
    element.replaceChildren();
    current = text;
    marked = fields;
    if (!text) return;

    const icon = el('span', 'form-error-icon', '！'), detail = el('div');
    icon.setAttribute('aria-hidden', 'true');
    detail.append(el('strong', '', title), el('span', '', text));
    element.append(icon, detail);
    for (const field of marked) {
      const descriptions = field.getAttribute('aria-describedby');
      field.setAttribute('aria-describedby', descriptions ? `${descriptions} ${element.id}` : element.id);
      field.setAttribute('aria-invalid', 'true');
      field.classList.add('form-error-field');
    }
  }

  return { element, show };
}

/** 確認用のダイアログを開く。閉じた後は部品を片付け、元の要素へフォーカスを戻す。 */
export function showDialog(
  title: string,
  body: HTMLElement,
  actions: HTMLElement[] = [],
  closeLabel = '閉じる',
): HTMLDialogElement {
  const previous = document.activeElement;
  const dialog = el('dialog', 'dialog'),
    heading = el('h2', '', title);

  heading.id = 'dialog-title';
  dialog.setAttribute('aria-labelledby', heading.id);

  const close = button(closeLabel, () => dialog.close(), 'button secondary');
  const footer = el('div', 'dialog-actions');

  footer.append(...actions, close);
  dialog.append(heading, body, footer);
  document.body.append(dialog);
  dialog.showModal();
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener(
    'close',
    () => {
      dialog.remove();

      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    },
    { once: true },
  );

  return dialog;
}
