function mountStartup(root, course, base) {
  const find = selector => root.querySelector(selector);
  const groups = course.groups;
  const steps = groups.flatMap((group, phase) => group.items.map(item => ({...item, phase})));
  let index = 0, source = 0, timer;
  const controls = find('.st-controls');
  const play = find('.st-play');
  function stop() {
    clearInterval(timer);
    timer = null;
    play.textContent = index === steps.length-1 ? '重播' : '▶ 播放';
  }
  function draw() {
    const active = steps[index];
    const file = active.sources[source];
    find('.st-count').textContent = '步骤 '+(index+1)+' / '+steps.length;
    find('.st-title').textContent = active.name;
    find('.st-note').textContent = active.text;
    find('.st-tabs').querySelectorAll('button').forEach((button,i)=>{
      button.setAttribute('aria-pressed', i === source);
    });
    const link = find('.st-file');
    link.textContent = file.path+' · L'+file.start+'–'+file.end+(file.local ? '' : ' ↗');
    if (file.local) link.removeAttribute('href');
    else link.href = base+file.path+'#L'+file.start+'-L'+file.end;
    find('.read-file pre').replaceChildren(...file.code.split('\n').map((line,i)=>{
      const span = document.createElement('span');
      span.dataset.line = file.start+i;
      span.classList.toggle('focus-line',file.focus === file.start+i);
      span.textContent = line;
      return span;
    }));
    find('.st-focus').textContent = '高亮第 '+file.focus+' 行 · '+(file.local ? '实战包源码' : '37c2af8ff');
    find('.st-phases').querySelectorAll('button').forEach((button,i)=>{
      button.setAttribute('aria-pressed', i === active.phase);
    });
    find('.st-steps').replaceChildren(...steps.flatMap((item,i)=>{
      if (item.phase !== active.phase) return [];
      const button = document.createElement('button');
      button.textContent = String(i+1).padStart(2,'0')+'　'+item.name;
      button.setAttribute('aria-pressed',i===index);
      button.onclick=()=>{jump(i);find('.st-steps [aria-pressed=true]').focus({preventScroll:true});};
      return [button];
    }));
    controls.querySelector('.st-prev').disabled = !index;
    controls.querySelector('.st-next').disabled = index===steps.length-1;
    if (index === steps.length-1 || !timer) stop();
  }
  function jump(i) {
    stop();
    index=i;
    draw();
  }
  find('.st-phases').replaceChildren();
  groups.forEach((group,i)=>{
    const button = document.createElement('button');
    button.textContent = group.title;
    button.onclick=()=>jump(steps.findIndex(item=>item.phase===i));
    find('.st-phases').append(button);
  });
  find('.st-tabs').querySelectorAll('button').forEach((button,i)=>{
    button.onclick=()=>{source=i;jump(index);};
  });
  find('.st-prev').onclick=()=>jump(index-1);
  find('.st-next').onclick=()=>jump(index+1);
  find('.st-reset').onclick=()=>{source=0;jump(0);};
  play.onclick=()=>{
    if (timer) return stop();
    if (index===steps.length-1) jump(0);
    play.textContent='暂停';
    timer=setInterval(()=>{index++;draw();},8000);
  };
  draw();
  return stop;
}
