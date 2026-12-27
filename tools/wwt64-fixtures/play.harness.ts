import { harness } from "../harness";

const mount = `(async () => {
    const f = document.createElement('iframe');
    f.id = 'wwt64-game';
    f.style.cssText = 'position:fixed;inset:0;z-index:2147483647;border:none;width:100%;height:100%;';
    f.src = '/tools/wwt64-fixtures/play.html';
    await new Promise(resolve => { f.onload = resolve; document.body.appendChild(f); });
    const page = f.contentDocument;
    const ready = async () => {
        const action = page.querySelector('#action');
        while (action.disabled) await new Promise(requestAnimationFrame);
        const error = page.querySelector('#error');
        if (!error.hidden) throw new Error(error.textContent);
        const ctx = page.querySelector('#screen').getContext('2d');
        if (String(ctx.getImageData(32,52,1,1).data) !== '156,104,218,255') throw new Error('Missing cockpit');
        return page.querySelector('[aria-pressed=true]').dataset.api;
    };
    const seen = [await ready()];
    for (const api of ['d3d10', 'd3d10_1', 'd3d11']) {
        page.querySelector('[data-api='+api+']').click();
        const selected = await ready();
        if (selected !== api) throw new Error('API switch failed');
        seen.push(selected);
    }
    return seen;
})()`;

const controls = `(async () => {
    const f = document.getElementById('wwt64-game');
    const page = f.contentDocument;
    const button = page.getElementById('action');
    const ctx = page.querySelector('#screen').getContext('2d');
    const atStart = () => String(ctx.getImageData(32,52,1,1).data) === '156,104,218,255';
    page.querySelector('#left').click();
    while (atStart()) await new Promise(requestAnimationFrame);
    button.click();
    if (page.querySelector('#overlay').hidden) throw new Error('Failed to pause');
    page.querySelector('#restart').click();
    while (!atStart()) await new Promise(requestAnimationFrame);
    button.click();
    return page.querySelector('#status').textContent;
})()`;

try {
    const run = await harness().evalPage(mount, 30000).pageShot("logs/lumen-drift.png").evalPage(controls, 10000).run();
    if (!run.ok) throw new Error(run.error?.message || "Game smoke failed");
    console.log(run.steps.map(step => step.result));
} finally {
    await harness().evalPage("document.getElementById('wwt64-game')?.remove(); true").run();
}
