// Check the local and public build, including the independent recovery endpoint.
const targets = process.argv.slice(2);
if (!targets.length) targets.push('http://127.0.0.1:3000/');
const request = url => fetch(url, {
  redirect: 'manual', signal: AbortSignal.timeout(10000), cache: 'no-store',
  headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
});
function describe(response) {
  return 'HTTP ' + response.status + ' | ' + (response.headers.get('content-type') || 'geen Content-Type') +
    ['age', 'x-cache', 'cf-cache-status', 'location'].map(key => {
      const value = response.headers.get(key); return value ? ' | ' + key + '=' + value : '';
    }).join('');
}
async function checkPage(target, route) {
  const url = new URL(route, target);
  console.log('\n' + url.href);
  const page = await request(url);
  if (!page.ok) throw Error(describe(page));
  const html = await page.text();
  const match = html.match(/<script[^>]*\bid=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
  const id = match && JSON.parse(match[1]).buildId;
  if (!id) throw Error('Geen Next.js build-ID in HTML');
  console.log('Build-ID: ' + id + ' | ' + describe(page));
  const urls = [...new Set([...html.matchAll(/(?:src|href)=["']([^"']+)["']/gi)]
    .map(m => new URL(m[1], url))
    .filter(u => u.origin === url.origin && u.pathname.startsWith('/_next/static/') && /\.(js|css)$/.test(u.pathname))
    .map(u => u.href))];
  if (!urls.some(u => new URL(u).pathname.endsWith('.js')) || !urls.some(u => new URL(u).pathname.endsWith('.css'))) {
    throw Error('Next.js JavaScript of CSS ontbreekt in HTML');
  }
  const results = await Promise.allSettled(urls.map(async assetUrl => {
    const response = await request(assetUrl);
    const type = response.headers.get('content-type') || '';
    const valid = new URL(assetUrl).pathname.endsWith('.js') ? /javascript|ecmascript/i.test(type) : /text\/css/i.test(type);
    if (!response.ok || !valid || !(await response.arrayBuffer()).byteLength) throw Error(assetUrl + ' | ' + describe(response));
  }));
  const failures = results.filter(result => result.status === 'rejected');
  for (const failure of failures) console.error('FOUT: ' + failure.reason.message);
  if (failures.length) throw Error(failures.length + '/' + urls.length + ' app-bestanden ontbreken');
  console.log(urls.length + ' JS/CSS-bestanden OK');
  return id;
}
async function run() {
  let failed = false;
  let expectedBuild = process.env.POS_EXPECT_BUILD_ID;
  for (const target of targets) {
    for (const route of ['/', '/login']) {
      try {
        const id = await checkPage(target, route);
        if (!expectedBuild) expectedBuild = id;
        else if (id !== expectedBuild) throw Error('Andere build-ID dan ' + expectedBuild + '; controleer proxycache/PM2.');
      } catch (error) {
        failed = true; console.error('FOUT: ' + target + ' ' + route + ' | ' + error.message);
      }
    }
    for (const route of ['/api/recover', '/recover.html', '/sw.js']) {
      try {
        const response = await request(new URL(route, target));
        const body = await response.text();
        const valid = route === '/sw.js' ? /javascript|ecmascript/i.test(response.headers.get('content-type') || '') && body.includes('addEventListener') : body.includes('BDM POS herstellen');
        if (!response.ok || !valid) throw Error(describe(response));
        console.log(target + ' ' + route + ' OK');
      } catch (error) {
        failed = true; console.error('FOUT: ' + target + ' ' + route + ' | ' + error.message);
      }
    }
  }
  if (failed) process.exitCode = 1;
  else console.log('\nPOS bestanden, herstelroutes en build-ID gecontroleerd.');
}
run().catch(error => { console.error(error.message); process.exitCode = 1; });
