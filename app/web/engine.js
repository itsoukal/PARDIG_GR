// The page's engine when it runs from the Python app. It offers what the engine of the web version offers,
// but app.py reads the data and writes the files. app.py fills in CONFIG.
const PARDIG = (() => {
  const CONFIG = /*CONFIG*/;
  async function post(path, body) {
    if (!CONFIG.ZONES) throw new Error('The app has been updated. Close its black window, start it again and reload this page.'); // an older app.py is still running
    let r;
    try { r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-PARDIG': '1' }, body: JSON.stringify(body) }); }
    catch { throw new Error('The app has stopped. Start it again, then reload this page.'); }
    if (!r.ok) throw new Error(await r.text());
    return r;
  }
  async function inspect({ rec, cell, zone }) {
    const b = await (await post('/api/inspect', { rec, cell: [cell.j, cell.i], zone })).arrayBuffer(), n = new DataView(b).getUint32(0, true);
    return { years: JSON.parse(new TextDecoder().decode(new Uint8Array(b, 4, n))), q: new Int16Array(b, 4 + n) };
  }
  async function build(o, progress = () => {}) {
    const r = await post('/api/build', { ...o, cells: o.cells.map(c => [c.j, c.i]), folder: folder.value });
    const rd = r.body.pipeThrough(new TextDecoderStream()).getReader(); let text = '', done = null;
    for (;;) {
      let x; try { x = await rd.read(); } catch { x = { done: true }; }
      if (x.done) break;
      const lines = (text + x.value).split('\n'); text = lines.pop();
      for (const l of lines) { const m = JSON.parse(l); if (m.progress) progress(...m.progress); else if (m.error) throw new Error(m.error); else done = m.ok; }
    }
    if (!done) throw new Error('The app has stopped. Start it again, then reload this page.');
    return done;
  }

  // ---------- what the web version does not have: a folder to save in ----------
  const folder = Object.assign(document.createElement('input'), { type: 'text', id: 'folder', value: CONFIG.FOLDER, spellcheck: false, autocomplete: 'off' });
  const label = Object.assign(document.createElement('label'), { className: 'small', textContent: 'Save in this folder' });
  folder.style.cssText = 'width:100%;color:var(--ink);margin-top:4px'; label.append(folder); document.getElementById('fmts').parentElement.append(label);
  function saved(r, el, size) {
    const open = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Open folder' });
    open.style.cssText = 'display:block;margin-top:8px';
    open.onclick = () => post('/api/open', { folder: r.folder }).catch(err => { el.textContent = 'The folder could not be opened: ' + err.message; });
    el.replaceChildren(`Saved ${size(r.size)} in ${r.folder}`, open);
  }
  return { ...CONFIG, lagOf: zone => 4 * zone, zoneName: zone => zone ? 'UTC+' + zone : 'UTC', inspect, build, app: { saved } };
})();
