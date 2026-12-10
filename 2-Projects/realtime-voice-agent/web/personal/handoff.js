// Used by both private clients. A busy response never initiates a move on its own.
window.PersonalHandoff = (() => {
  let endedAt = -Infinity;
  function ended() { endedAt = performance.now(); }

  function confirmMove(current) {
    const dialog = document.createElement('dialog');
    dialog.className = 'handoff-dialog';
    const title = document.createElement('h2');
    title.textContent = '接到此设备？';
    const detail = document.createElement('p');
    detail.textContent = '小可正在另一台设备上通话。接过来后，原设备会结束通话。';
    const keep = document.createElement('button');
    keep.textContent = '留在原设备';
    const move = document.createElement('button');
    move.textContent = '接到此设备';
    dialog.setAttribute('aria-label', title.textContent);
    dialog.append(title, detail, keep, move);
    document.body.append(dialog);
    return new Promise(resolve => {
      const timer = setInterval(() => { if (!current()) dialog.close('cancel'); }, 200);
      dialog.addEventListener('close', () => {
        clearInterval(timer);
        dialog.remove();
        resolve(current() && dialog.returnValue === 'move');
      }, {once:true});
      keep.onclick = () => dialog.close('cancel');
      move.onclick = () => dialog.close('move');
      dialog.showModal();
      keep.focus();
    });
  }

  async function ticket(request, current, progress) {
    const previousEnd = endedAt;
    endedAt = -Infinity;
    let reply = await request();
    if (reply?.error === 'call_active' && performance.now() - previousEnd < 2500) {
      progress('正在结束上一通…');
      // Request a normal ticket while the old Worker completes its release.
      // A genuine competing call still requires explicit confirmation below.
      while (reply?.error === 'call_active' && performance.now() - previousEnd < 2500) {
        await new Promise(done => setTimeout(done, 200));
        if (!current()) throw Error('已取消连接');
        reply = await request();
      }
    }
    if (reply?.error === 'call_active' && Number.isSafeInteger(reply.generation) && reply.generation > 0) {
      if (!current() || !(await confirmMove(current))) throw Error('通话留在原设备');
      const generation = reply.generation;
      const claim = /^[0-9a-f]{32}$/.test(reply.retry_id) ? reply.retry_id : Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2,'0')).join('');
      const limit = performance.now() + 20000;
      progress('正在等待原设备结束通话');
      while (current()) {
        reply = await request(generation, claim);
        if (reply?.state !== 'releasing') break;
        if (performance.now() >= limit) throw Error('原设备尚未完成交接，请稍后重试');
        await new Promise(done => setTimeout(done, 650));
      }
    }
    if (!current()) throw Error('已取消连接');
    if (reply?.error === 'handoff_in_progress' || reply?.error === 'call_changed') throw Error('通话状态已变化，请重新连接');
    if (!reply?.token || !reply?.url) throw Error('签票服务暂不可用');
    return reply;
  }
  return {ticket,ended};
})();
