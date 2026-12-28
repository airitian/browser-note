// 注册记录展示层：登记表单 / 消息详情已登记状态条 / 注册记录面板列表。
// 与 inbox-view 同约定：全部用 DOM API + textContent 构建，只有 http(s) 地址才生成 <a>。
import { REGISTRATION_METHODS, normalizeMethod } from './register-records.js';

// 无原型对象：method=constructor/toString 时不能取到原型链函数拼进 className
const METHOD_CLASS = Object.assign(Object.create(null), {
  'Google': 'm-google',
  '邮箱': 'm-email',
  'Linux.do': 'm-linux',
  'GitHub': 'm-github',
  '手机号': 'm-phone',
});

function makeButton(text, className, onClick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = className;
  b.textContent = text;
  b.onclick = onClick;
  return b;
}

export function buildMethodTag(method) {
  const span = document.createElement('span');
  span.className = 'method-tag ' + (METHOD_CLASS[normalizeMethod(method)] || 'm-email');
  span.textContent = method || '';
  return span;
}

// 登记 / 编辑共用表单：注册地址输入 + 五个方式 chips + 错误/提示 + 保存/取消
export function buildRegForm(draft, error, handlers = {}) {
  const d = draft || { address: '', method: '' };
  const form = document.createElement('div');
  form.className = 'reg-form';

  const title = document.createElement('div');
  title.className = 'reg-form-title';
  title.textContent = '登记到「注册记录」';
  form.appendChild(title);

  const row1 = document.createElement('div');
  row1.className = 'reg-row';
  const lab1 = document.createElement('span');
  lab1.className = 'reg-label';
  lab1.textContent = '注册地址';
  const input = document.createElement('input');
  input.className = 'reg-input';
  input.type = 'text';
  input.setAttribute('data-field', 'reg-address');
  input.placeholder = 'https://... 填写注册网站的注册地址';
  input.value = d.address || '';
  input.oninput = () => {
    if (typeof handlers.onInputAddress === 'function') handlers.onInputAddress(input.value);
  };
  input.onkeydown = (e) => { // 回车直接保存，不必再点按钮
    if (e.key === 'Enter') {
      e.preventDefault();
      if (typeof handlers.onSave === 'function') handlers.onSave();
    }
  };
  row1.append(lab1, input);
  form.appendChild(row1);

  const row2 = document.createElement('div');
  row2.className = 'reg-row';
  const lab2 = document.createElement('span');
  lab2.className = 'reg-label';
  lab2.textContent = '注册方式';
  const methods = document.createElement('div');
  methods.className = 'reg-methods';
  for (const m of REGISTRATION_METHODS) {
    const chip = makeButton(m, 'method-chip' + (normalizeMethod(d.method) === m ? ' on' : ''), () => {
      if (typeof handlers.onPickMethod === 'function') handlers.onPickMethod(m);
    });
    chip.setAttribute('data-m', m);
    methods.appendChild(chip);
  }
  row2.append(lab2, methods);
  form.appendChild(row2);

  if (error) {
    const err = document.createElement('div');
    err.className = 'reg-error';
    err.textContent = error;
    form.appendChild(err);
  } else {
    const tip = document.createElement('div');
    tip.className = 'reg-tip';
    tip.textContent = '地址只取消息里的注册链接，不会填原帖；没有请手动填写注册网站的地址；方式必选';
    form.appendChild(tip);
  }

  const actions = document.createElement('div');
  actions.className = 'reg-form-actions';
  actions.append(
    makeButton('保存记录', 'tool-btn reg-form-btn primary', () => {
      if (typeof handlers.onSave === 'function') handlers.onSave();
    }),
    makeButton('取消', 'tool-btn reg-form-btn', () => {
      if (typeof handlers.onCancel === 'function') handlers.onCancel();
    }),
  );
  form.appendChild(actions);
  return form;
}

// 消息详情里的已登记绿色条：✓ 已登记 + 方式标签 + 地址链接 + 修改 / 取消登记
export function buildSavedRegBar(rec, handlers = {}) {
  const box = document.createElement('div');
  box.className = 'reg-saved';
  const tag = document.createElement('span');
  tag.className = 'reg-saved-tag';
  tag.textContent = '✓ 已登记';
  box.appendChild(tag);
  box.appendChild(buildMethodTag(rec.method));
  const addr = String(rec.address || '');
  if (/^https?:\/\//i.test(addr)) {
    const a = document.createElement('a');
    a.href = addr;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = addr;
    box.appendChild(a);
  } else {
    const span = document.createElement('span');
    span.textContent = addr;
    box.appendChild(span);
  }
  box.append(
    makeButton('修改', 'link-btn', () => {
      if (typeof handlers.onEdit === 'function') handlers.onEdit(rec.msgId);
    }),
    makeButton('取消登记', 'link-btn danger', () => {
      if (typeof handlers.onUnreg === 'function') handlers.onUnreg(rec.msgId);
    }),
  );
  return box;
}

// 渲染注册记录面板：
// elements = { countEl, chipsEl, listEl }
// opts = { filter, editingId, editDraft, error, confirmId, msgTitles: Map<msgId,title> }
// handlers = { onFilter, onEdit, onEditAddress, onEditPickMethod, onSaveEdit, onCancelEdit,
//              onDeleteStart, onCancelDelete, onDeleteConfirm, onCopy, onJump }
export function renderRecordsView(elements, records, opts = {}, handlers = {}) {
  const countEl = elements && elements.countEl;
  const chipsEl = elements && elements.chipsEl;
  const listEl = elements && elements.listEl;
  const call = (name, ...args) => {
    const fn = handlers[name];
    if (typeof fn === 'function') fn(...args);
  };
  // 重复 id 展示去重（保留首个，与 parseRegisterRecords 同口径，防双编辑表单）
  const seenIds = new Set();
  const all = (Array.isArray(records) ? records.filter((r) => {
    if (!r || seenIds.has(r.id)) return false;
    seenIds.add(r.id); return true;
  }) : []).sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  if (countEl) countEl.textContent = '共 ' + all.length + ' 条';

  const filter = opts.filter || '全部';
  if (chipsEl) {
    chipsEl.innerHTML = '';
    const counts = new Map(REGISTRATION_METHODS.map((m) => [m, 0]));
    let otherCount = 0; // 枚举外 method 归入「其他」，计数与筛选都可见
    for (const r of all) {
      const m = normalizeMethod(r.method);
      if (counts.has(m)) counts.set(m, counts.get(m) + 1);
      else otherCount++;
    }
    chipsEl.appendChild(makeButton('全部 ' + all.length,
      'inbox-chip' + (filter === '全部' ? ' active' : ''), () => call('onFilter', '全部')));
    for (const m of REGISTRATION_METHODS) {
      const chip = makeButton(m + ' ' + counts.get(m),
        'inbox-chip' + (filter === m ? ' active' : ''), () => call('onFilter', m));
      chip.setAttribute('data-m', m);
      chipsEl.appendChild(chip);
    }
    if (otherCount) {
      chipsEl.appendChild(makeButton('其他 ' + otherCount,
        'inbox-chip' + (filter === '其他' ? ' active' : ''), () => call('onFilter', '其他')));
    }
  }

  if (!listEl) return;
  const prevScroll = listEl.scrollTop || 0;
  listEl.innerHTML = '';

  const appendEmpty = (mainText, subText) => {
    const box = document.createElement('div');
    box.className = 'rec-empty';
    const d1 = document.createElement('div');
    d1.textContent = mainText;
    box.appendChild(d1);
    if (subText) {
      const d2 = document.createElement('div');
      d2.className = 'rec-empty-sub';
      d2.textContent = subText;
      box.appendChild(d2);
    }
    listEl.appendChild(box);
  };

  if (!all.length) {
    appendEmpty('还没有登记记录', '在消息详情里点「登记注册」，会把注册地址与方式记到这里');
    listEl.scrollTop = prevScroll;
    return;
  }
  const shown = filter === '全部' ? all
    : filter === '其他' ? all.filter((r) => !REGISTRATION_METHODS.includes(normalizeMethod(r.method)))
    : all.filter((r) => normalizeMethod(r.method) === filter);
  if (!shown.length) {
    appendEmpty('该方式暂无登记记录', '');
    listEl.scrollTop = prevScroll;
    return;
  }

  for (const rec of shown) {
    const item = document.createElement('div');
    item.className = 'rec-item';
    item.setAttribute('data-rec-id', rec.id);

    if (opts.editingId === rec.id) {
      item.classList.add('editing');
      item.appendChild(buildRegForm(opts.editDraft || { address: rec.address, method: rec.method },
        opts.error || '', {
          onInputAddress: (v) => call('onEditAddress', v),
          onPickMethod: (m) => call('onEditPickMethod', m),
          onSave: () => call('onSaveEdit', rec.id),
          onCancel: () => call('onCancelEdit'),
        }));
      listEl.appendChild(item);
      continue;
    }

    const top = document.createElement('div');
    top.className = 'rec-top';
    const time = document.createElement('span');
    time.className = 'rec-time';
    time.textContent = rec.at || '';
    top.appendChild(time);
    top.appendChild(buildMethodTag(rec.method));
    const ops = document.createElement('span');
    ops.className = 'rec-ops';
    if (opts.confirmId === rec.id) {
      ops.append(
        makeButton('取消', 'link-btn', () => call('onCancelDelete')),
        makeButton('确认删除', 'rec-del-confirm', () => call('onDeleteConfirm', rec.id)),
      );
    } else {
      ops.append(
        makeButton('编辑', 'link-btn', () => call('onEdit', rec.id)),
        makeButton('删除', 'link-btn danger', () => call('onDeleteStart', rec.id)),
      );
    }
    top.appendChild(ops);
    item.appendChild(top);

    const src = document.createElement('div');
    src.className = 'rec-src';
    src.appendChild(document.createTextNode('来源：'));
    const titles = opts.msgTitles;
    const title = titles && typeof titles.get === 'function' ? titles.get(rec.msgId) : '';
    if (title != null && title !== '') {
      src.appendChild(makeButton(title, 'rec-src-link', () => call('onJump', rec.msgId)));
    } else {
      src.appendChild(document.createTextNode('（消息已不在）'));
    }
    item.appendChild(src);

    const addrRow = document.createElement('div');
    addrRow.className = 'rec-addr';
    addrRow.appendChild(document.createTextNode('注册地址：'));
    const addr = String(rec.address || '');
    if (/^https?:\/\//i.test(addr)) {
      const a = document.createElement('a');
      a.href = addr;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = addr;
      addrRow.appendChild(a);
    } else {
      addrRow.appendChild(document.createTextNode(addr));
    }
    addrRow.appendChild(makeButton('复制', 'mini-btn', () => call('onCopy', rec)));
    item.appendChild(addrRow);

    listEl.appendChild(item);
  }
  listEl.scrollTop = prevScroll;
}
