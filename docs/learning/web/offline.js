const downloadButton = document.getElementById('download');
if (location.protocol === 'file:') downloadButton.remove();
downloadButton.onclick = async event => {
  event.preventDefault();
  try {
    const read = async name => {
      const response = await fetch(name);
      if (!response.ok) throw new Error(name);
      return response.text();
    };
    const doc = new DOMParser().parseFromString(await read('index.html'), 'text/html');
    doc.getElementById('download').remove();
    for (const link of doc.querySelectorAll('link[rel=stylesheet]')) {
      const style = doc.createElement('style');
      style.textContent = await read(link.getAttribute('href'));
      link.replaceWith(style);
    }
    for (const external of doc.querySelectorAll('script[src]')) {
      const name = external.getAttribute('src');
      external.remove();
      if (name === 'offline.js') continue;
      const script = doc.createElement('script');
      script.textContent = (await read(name)).replace(/<\/script/gi, '<\\/script');
      doc.body.append(script);
    }
    const link = document.createElement('a');
    const file = new Blob(['<!doctype html>',doc.documentElement.outerHTML],{type:'text/html;charset=utf-8'});
    link.download = downloadButton.download;
    link.href = URL.createObjectURL(file);
    link.click();
    setTimeout(()=>URL.revokeObjectURL(link.href),30000);
  } catch {
    window.alert('无法生成离线版，请确认本地服务运行正常。');
  }
};
