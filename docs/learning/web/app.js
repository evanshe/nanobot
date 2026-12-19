'use strict';

const { weeks, planHtml, mapHtml, lessonHtml, map } = window.LEARN;
const $ = id => document.getElementById(id);
const paths = {
  book: 'M12 6Q8 3 2 5v14q6-2 10 1 4-3 10-1V5q-6-2-10 1v14',
  nodes: 'M9 3h6v6H9zM3 16h6v5H3zm12 0h6v5h-6zM6 16v-4h12v4M12 9v3',
  code: 'M7 7l-5 5 5 5m10-10 5 5-5 5M14 4l-4 16',
  download: 'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
  save: 'M4 4h13l4 4v13H3V4ZM8 4v6h8V4M7 21v-7h10v7',
  left: 'M15 6l-6 6 6 6', right: 'M9 6l6 6-6 6',
  arrow: 'M4 12h16m-6-6 6 6-6 6', done: 'M4 12l5 5L20 6',
  play: 'M6 4l13 8-13 8Z', pause: 'M8 5v14M16 5v14',
  reset: 'M4 11a8 8 0 1 1 2 7M4 5v6h6',
  model: 'M3 7l9-5 9 5v10l-9 5-9-5ZM3 7l9 5 9-5m-9 5v10',
  terminal:'M3 4h18v16H3ZM7 9l3 3-3 3m6 0h4',
  chat:'M3 4h18v14H8l-5 3Z M8 9h8m-8 4h5',
  menu:'M4 6h16M4 12h12M4 18h16',
  loop:'M4 11a8 8 0 0 1 14-4l2 3m0-6v6h-6M20 13a8 8 0 0 1-14 4l-2-3m0 6v-6h6',
  tools:'M14 4a6 6 0 0 0-6 8l-6 6 4 4 6-6a6 6 0 0 0 8-6l-4 4-6-6Z',
};
const icon = name => `<svg class="icon" aria-hidden="true" viewBox="0 0 24 24"><path d="${paths[name]}"/></svg>`;
document.querySelectorAll('[data-icon]').forEach(el => el.insertAdjacentHTML('afterbegin', icon(el.dataset.icon)));

const courses = window.LEARN.courses;
const route = day => day === 1 ? '#lesson' : day === 2 ? '#startup' : '#lesson-' + day;
let currentDay = 2;
const key = 'nanobot.learn.v1';
let state = { week: 0, done: [] };
function memoryOnly() { $('storage').textContent = '存储不可用，进度仅本次有效'; }
try {
  const saved = JSON.parse(localStorage.getItem(key));
  if (saved && weeks[saved.week] && Array.isArray(saved.done)) state = saved;
} catch { memoryOnly(); }
function save() {
  try { localStorage.setItem(key, JSON.stringify(state)); } catch { memoryOnly(); }
}
function complete(id, checked) {
  state.done = state.done.filter(n => n !== id);
  if (checked) state.done.push(id);
  save();
  refreshProgress();
}
const phases = { B: '源码学习', C: '二次开发', D: '架构设计' };
const completed = week => week.days.filter(d => state.done.includes(d.id)).length;
$('extras').innerHTML = planHtml.replace('href="./LOCAL.md"', 'href="#lesson-11"');
$('setup').innerHTML = window.LEARN.setup;
$('lab-pack').href = 'data:application/zip;base64,' + window.LEARN.pack;
$('copy-lab').onclick = async () => {
  const cmd = $('lab-command');
  try {
    await navigator.clipboard.writeText(cmd.textContent);
    $('copy-lab').textContent = '已复制';
  } catch {
    const range = document.createRange();
    range.selectNodeContents(cmd);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    $('copy-lab').textContent = '已选中，请复制';
  }
};
$('index').innerHTML = mapHtml;
$('analysis').innerHTML = lessonHtml;
document.querySelectorAll('article table').forEach(table => {
  const scroll = document.createElement('div');
  scroll.className = 'table-scroll';
  table.before(scroll);
  scroll.append(table);
});
$('weeks').innerHTML = weeks.map((w, i) => `
  <button class="week" data-week="${i}">
    <span class="number"></span>
    <span><small>第 ${i+1} 周 · ${phases[w.phase]}</small>${w.title}</span>
    ${icon('right')}
  </button>`).join('');
$('week-switch').innerHTML = ['上一周','下一周'].map((label,i) =>
  `<button class="btn" aria-label="${label}" title="${label}">${icon(i ? 'right':'left')}</button>`).join('');

function refreshProgress() {
  const count = weeks.reduce((sum, week) => sum + completed(week), 0);
  $('finish2').disabled = state.done.includes(currentDay);
  $('finish2').textContent = state.done.includes(currentDay) ? `第 ${currentDay} 天已完成` : `标记第 ${currentDay} 天完成`;
  $('total').value = count;
  $('percent').textContent = Math.round(count / 30 * 100) + '%';
  $('count').textContent = `已完成 ${count} / 30 项任务`;
  $('weekcount').textContent = `${completed(weeks[state.week])} / 5 已完成`;
  document.querySelectorAll('.week').forEach((button, i) => {
    const done = completed(weeks[i]) === 5;
    button.setAttribute('aria-pressed', i === state.week);
    button.classList.toggle('done', done);
    button.querySelector('.number').innerHTML = done ? icon('done') : '0' + (i+1);
  });
  document.querySelectorAll('.task input').forEach(el => {
    el.checked = state.done.includes(Number(el.value));
    el.closest('.task').classList.toggle('done', el.checked);
  });
  $('finish').innerHTML = icon('done') + (state.done.includes(1) ? '第一天已完成' : '标记第一天完成');
  $('finish').disabled = state.done.includes(1);
  $('start').innerHTML = (state.done.includes(1) ? '复习第一课' : '开始第一课') + icon('arrow');
}

function selectWeek(index) {
  const week = weeks[index];
  state.week = index;
  $('phase').textContent = `阶段 ${week.phase} · ${phases[week.phase]}`;
  $('current').textContent = `第 ${index+1} 周　${week.title}`;
  $('week-switch').firstElementChild.disabled = index === 0;
  $('week-switch').lastElementChild.disabled = index === weeks.length-1;
  $('tasks').innerHTML = week.days.map(({id,title,html}) => `
    <div class="task">
      <input type="checkbox" id="day-${id}" value="${id}" aria-label="完成第 ${id} 天 ${title}">
      <div>
        <label for="day-${id}"><span>DAY ${String(id).padStart(2,'0')}</span>${title}</label>
        <p>${html}</p>
      </div>
      <a href="${route(id)}" class="open-course">第 ${id} 课 ${icon('arrow')}</a>
    </div>`).join('');
  refreshProgress();
}
document.querySelectorAll('.week').forEach((button, i) => {
  button.onclick = () => {
    selectWeek(i);
    save();
    if (innerWidth <= 800) button.scrollIntoView({block:'nearest',inline:'center'});
  };
});
Array.from($('week-switch').children).forEach((button,i) => {
  button.onclick = () => document.querySelectorAll('.week')[state.week + (i ? 1 : -1)].click();
});
$('tasks').onchange = e => complete(Number(e.target.value), e.target.checked);
$('finish').onclick = () => complete(1,true);
selectWeek(state.week);

// Links in each panel come from the question index in map.md.
const modules = [
  ['CLI', '单次命令', 'terminal', 0, '单条命令走 process_direct，直接进入消息处理流程。'],
  ['MessageBus', '渠道消息', 'chat', 1, '消息总线接收来自 WebUI 和聊天渠道的消息，交给运行时处理。'],
  ['AgentLoop', '组织对话', 'loop', 1, '确定本轮会话和工作区，协调上下文、执行与投递。斜杠命令有时会提前返回。'],
  ['Session', '会话历史', 'save', 5, '同一会话保留历史。长期记忆还能在后续会话提供偏好和其他上下文。'],
  ['Context', '组装消息', 'menu', 2, 'ContextBuilder 把系统指令、历史消息和本次输入组装起来。技能和记忆也会影响模型能看到的内容。'],
  ['AgentRunner', '执行循环', 'loop', 4, '每轮请求模型，按需执行工具。工具结果会加入下一次请求，直到模型给出答案或达到上限。'],
  ['Provider', '模型接口', 'model', 3, '把消息发送给选中的模型，返回文本或工具请求。模型本身不执行本地工具。'],
  ['Tools', '工具调用', 'tools', 7, '工具注册表按名称找到可用工具。执行后，用调用 ID 把结果关联到对应的模型请求。'],
  ['Delivery', '交付回复', 'arrow', 6, '最终回复直接返回命令行，或通过渠道投递给原会话。重启后仍需要保持正确的会话归属。'],
];
$('graph').innerHTML = `
  <svg class="edges" viewBox="0 0 600 600" preserveAspectRatio="none" aria-hidden="true">
    <defs><marker id="tip" markerWidth="8" markerHeight="8" refX="6" refY="4" orient="auto-start-reverse">
      <path d="M0 0L7 4L0 8Z" fill="#6aa597"/></marker></defs>
    <g fill="none" stroke="#6aa597" stroke-width="1.8" marker-end="url(#tip)">
      <path d="M100 77V100Q100 110 110 110H250Q268 110 268 125V134"/>
      <path d="M500 77V100Q500 110 490 110H350Q332 110 332 125V134"/>
      <path d="M300 198V254"/><path d="M300 318V374"/>
      <path d="M380 167H500V248" marker-start="url(#tip)"/>
      <path d="M220 394H180" marker-start="url(#tip)"/>
      <path d="M380 394H420" marker-start="url(#tip)"/>
      <path d="M300 438V509"/>
    </g>
  </svg>` + modules.map(([name,desc,symbol],i) =>
    `<button class="node" data-node="${i}">${icon(symbol)}<b>${name}</b><span>${desc}</span></button>`).join('');

function inspectNode(i) {
  const day = [2, 3, 10, 6, 4, 7, 1, 5, 9][i];
  const [name, desc, symbol, row, definition] = modules[i];
  const {question,first,then,verify} = map[row];
  document.querySelectorAll('.node').forEach((n,j) => n.setAttribute('aria-pressed', i === j));
  $('inspector').innerHTML = `<div class="eyebrow">${icon(symbol)}${desc}</div>
    <h2>${name}</h2><p>${definition}</p><h3>${question}</h3>
    <dl><dt>先打开</dt><dd>${first}</dd><dt>再追踪</dt><dd>${then}</dd><dt>动手验证</dt><dd>${verify}</dd></dl>
    <a class="btn" href="${route(day)}">进入第 ${day} 课 ${icon('arrow')}</a>`;
}
document.querySelectorAll('.node').forEach((button,i) => button.onclick = () => {
  inspectNode(i);
  if (innerWidth <= 800) $('inspector').scrollIntoView({block:'nearest'});
});
inspectNode(5);

// Each frame models one point in tests/agent/test_runner_core.py.
const begin = ['接收任务','运行循环拿到用户消息，准备请求模型。','AgentRunner.run',0,0];
const ask = ['请求模型','模型要求查询目录，并返回一次工具请求。','list_dir · call_1',1,0];
const tool = ['执行工具','模拟工具返回结果，程序按调用 ID 将结果追加到消息中。','role = "tool" · tool_call_id = "call_1"',1,1];
const summary = ['禁用工具后收尾','两轮用完，模型只能根据已有证据总结。此时再发一次模型请求。','tools = None',3,2];
const traces = ['正常完成','超限总结','超限兜底'].map((title,i) => {
  const frames = [begin, ask, tool];
  if (!i) {
    frames.push(['再次请求模型','模型收到上轮的工具请求和对应结果，给出最终文本。','captured_second_call',2,1],
      ['返回答案','模型没有请求更多工具，正常结束。','final_content = "done"',2,1]);
  } else {
    // The fallback test deliberately reuses the same tool call ID.
    const id = i === 1 ? 'call_2' : 'call_1';
    frames.push(['再次请求模型','模型收到第一轮工具结果，又要求查询目录。','list_dir · '+id,2,1],
      ['再次执行工具','程序执行本轮查询并记录结果。两轮工具调用预算已经用完。','tool_call_id = "'+id+'"',2,2],
      summary, i === 1 ?
        ['返回模型总结','模型总结了两次查询，并说明仍需进一步调查。','stop_reason = "max_iterations"',3,2] :
        ['返回预设提示','模型仍要求执行工具。程序拒绝第三次执行，提示用户拆分任务。','_max_iterations_fallback',3,2]);
  }
  return {title,frames};
});
let scenario = 0, step = 0, timer;
$('scenarios').innerHTML = traces.map(t => `<button class="scenario">${t.title}</button>`).join('');
  const block = document.createElement('section');
  block.id = 'reading';
  const trace = document.getElementById('trace');
  trace.closest('.lab').append(block);
  let selection = 0;
  function renderSource() {
    const { sources, text } = window.LEARN.steps[scenario][step];
    if (!sources[selection]) selection = 0;
    const {path, start, end, focus, code} = sources[selection];
    const link = window.LEARN.sourceUrl + path + '#L' + start + '-L' + end;
    block.innerHTML = `
      <div class="read-head"><h3>源码跟读</h3><div class="read-tabs">
        ${sources.map((_, i) => `<button aria-pressed="${selection===i}">${['运行代码','测试用例','兜底分支'][i]}</button>`).join('')}
      </div></div>
      <div class="read-layout"><div class="read-file">
        <a href="${link}" target="_blank" rel="noopener noreferrer">${path} · L${start}–${end} ↗</a>
        <pre></pre></div>
        <div class="read-note"><b>步骤 ${step+1} · ${trace.querySelector('.readout h3').textContent}</b>
        <p>${text}</p><small>基线 37c2af8ff　·　高亮第 ${focus} 行</small></div>
      </div>`;
    const pre = block.querySelector('pre');
    code.split('\n').forEach((line,i) => {
      const row = document.createElement('span');
      row.dataset.line = start+i;
      row.classList.toggle('focus-line', start+i===focus);
      row.textContent = line;
      pre.append(row);
    });
    block.querySelectorAll('button').forEach((button,i) => button.onclick = () => {
      if (timer) { pause(); renderTrace(); }
      selection = i;
      renderSource();
      block.querySelectorAll('button')[i].focus({preventScroll:true});
    });
  }

function renderTrace() {
  const { frames } = traces[scenario];
  const [title,desc,code,requests,calls] = frames[step];
  const end = step === frames.length-1;
  document.querySelectorAll('.scenario').forEach((btn,i) => btn.setAttribute('aria-pressed',scenario === i));
  $('trace').innerHTML = `<div class="frames">${frames.map(([name],i) =>
    `<button class="frame ${i < step ? 'past' : ''}" aria-pressed="${i===step}"><span>${i < step ? icon('done') : i+1}</span>${name}</button>`).join('')}</div>
    <div class="readout" aria-live="polite">
      <div><h3>${title}</h3><p>${desc}</p><code>${code}</code></div>
      <div class="counters"><div>模型请求<strong>${requests}</strong></div><div>工具执行<strong>${calls}</strong></div></div>
    </div>`;
  renderSource();
  $('stepcount').textContent = `步骤 ${step+1} / ${frames.length}`;
  $('prev').disabled = !step;
  $('next').disabled = end;
  if (end) pause();
  $('play').innerHTML = timer ? icon('pause')+'暂停' : icon('play')+(end ? '重播':'播放');
}
function pause() { clearInterval(timer); timer = null; }
function jump(n) {
  pause();
  step = n;
  renderTrace();
}
document.querySelectorAll('.scenario').forEach((btn,i) => btn.onclick = () => { scenario=i; jump(0); });
$('trace').onclick = e => {
  const target = e.target.closest('.frame');
  if (!target) return;
  jump(Array.from(target.parentElement.children).indexOf(target));
  $('trace').querySelector('.frame[aria-pressed=true]').focus({preventScroll:true});
};
$('restart').onclick = () => jump(0);
$('next').onclick = () => jump(step+1);
$('prev').onclick = () => jump(step-1);
$('play').onclick = () => {
  if (timer) pause();
  else {
    if (step === traces[scenario].frames.length-1) step=0;
    timer = setInterval(() => { step++; renderTrace(); }, 5500);
  }
  renderTrace();
};
const picker = $('course-picker');
picker.add(new Option('01 · 工具调用循环', '#lesson'));
for (const [day, course] of Object.entries(courses)) {
  picker.add(new Option(day.padStart(2,'0')+' · '+course.title, route(Number(day))));
}
picker.onchange = () => { location.hash = picker.value; };
let stopCourse;
function showCourse(day) {
  currentDay = day;
  const course = courses[day];
  picker.value = route(day);
  $('course-number').textContent = (day <= 10 ? '源码学习' : day <= 20 ? '二次开发' : '架构设计')+' · 第 '+day+' 课 / 30';
  $('local-lab').hidden = day < 11;
  $('local-lab').querySelector('details').open = false;
  $('lab-command').textContent = 'python docs/learning/run.py '+day;
  $('copy-lab').textContent = '复制命令';
  $('course-title').textContent = course.title;
  $('course-lead').innerHTML = course.lead;
  $('practice').innerHTML = course.practice;
  $('previous-course').href = route(day-1);
  $('previous-course').textContent = '← 第 '+(day-1)+' 课';
  $('next-course').href = day < 30 ? route(day+1) : '#plan';
  $('next-course').textContent = day < 30 ? '第 '+(day+1)+' 课 →' : '返回学习计划 →';
  stopCourse = mountStartup($('startup-lab'), course, window.LEARN.sourceUrl);
  refreshProgress();
}
$('finish2').onclick = () => complete(currentDay,true);
function navigate() {
  stopCourse?.();
  pause();
  renderTrace();
  const day = Object.keys(courses).map(Number).find(n => route(n) === location.hash);
  const page = day ? '#startup' : ['#map','#lesson'].includes(location.hash) ? location.hash : '#plan';
  if (day) showCourse(day);
  document.querySelectorAll('nav a').forEach(link => {
    const active = link.hash === page;
    link.setAttribute('aria-current',active ? 'page':'false');
    $(link.hash.slice(1)).hidden = !active;
    if (active) document.title = (day ? courses[day].title : link.textContent) + ' · nanobot 学习工作台';
  });
  window.scrollTo(0,0);
}
window.addEventListener('hashchange',navigate);
navigate();
