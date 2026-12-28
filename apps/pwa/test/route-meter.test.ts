import test from 'node:test';
import assert from 'node:assert/strict';
import { RouteMeter, routeProtocols } from '../src/store/route-meter.ts';

test('route is negotiated, not inferred from latency, stale samples cannot survive reconnect', () => {
  const r = new RouteMeter(); let count = 0;
  const off = r.subscribe(() => {count++;});
  r.open(routeProtocols[0]); r.ping(100); r.pong(101.1);
  assert.deepEqual(r.read(),{route:'public',ms:1});
  r.ping(102); r.close(); r.pong(111); assert.equal(r.read(),null);
  r.open(routeProtocols[1]); r.pong(115); assert.deepEqual(r.read(),{route:'lan',ms:null});
  r.ping(300);r.pong(1300);assert.deepEqual(r.read(),{route:'lan',ms:1000});
  off();r.close();assert.equal(count,5);
});
test('unknown protocol, overlapping heartbeats and suspended phones', () => {
  const r = new RouteMeter();r.open('');r.ping(1);r.ping(5);r.pong(12);
  assert.deepEqual(r.read(),{route:'unknown',ms:11});r.pong(16);assert.equal(r.read()?.ms,11);
  r.ping(17);r.pong(30000);assert.equal(r.read()?.ms,null);
});

test('real client advertises both routes and does not reuse a previous socket measurement', async () => {
  const {createRequire} = await import('node:module');
  const {fileURLToPath} = await import('node:url');
  const load = createRequire(import.meta.url);
  const esbuild = createRequire(load.resolve('vite'))('esbuild');
  const result = await esbuild.build({entryPoints:[fileURLToPath(new URL('../src/store/link-client.ts',import.meta.url))],write:false,bundle:true,format:'esm',platform:'neutral',mainFields:['module','main']});
  const {AgyLinkClient} = await import('data:text/javascript;base64,'+Buffer.from(result.outputFiles[0].contents).toString('base64'));
  const root=globalThis as any, prevWindow=root.window,prevWS=root.WebSocket;
  const sockets:any[]=[];
  class Socket {
    static OPEN=1; static CLOSED=3; static CONNECTING=0;
    readyState=0; protocol=''; sent:any[]=[]; offers?:string[];
    constructor(url:string,offers?:string[]){this.offers=offers;sockets.push(this);}
    close(){this.readyState=3;}
    send(data:string){this.sent.push(JSON.parse(data));}
  }
  root.window={location:{protocol:'https:',host:'example.tail-test.ts.net:10000'},__AGY_LINK_BASE__:'/agy',setTimeout,clearTimeout,setInterval,clearInterval};root.WebSocket=Socket;
  const cli=new AgyLinkClient({identityKeyPair:{publicJwk:{}},clientName:'test',clientId:'test'});
  try {
    cli.connect(); const first=sockets[0];assert.deepEqual(first.offers,routeProtocols);
    first.readyState=1;first.protocol='agy-lan-v1';first.onopen();await cli.sendHello();
    assert.equal(first.sent.at(-1).type,'ping');
    const pong={data:JSON.stringify({kind:'control',type:'pong'})};first.onmessage(pong);
    assert.equal(cli.routeMeter.read().route,'lan');assert.ok(cli.routeMeter.read().ms>=1);
    cli.forceReconnect();assert.equal(cli.routeMeter.read(),null);
    const second=sockets[1];second.readyState=1;second.protocol='agy-public-v1';second.onopen();first.onmessage(pong);
    assert.deepEqual(cli.routeMeter.read(),{route:'public',ms:null});
    cli.forceReconnect();sockets[2].onclose({code:1006});cli.forceReconnect();assert.equal(sockets[3].offers,undefined);
  } finally {cli.destroy();root.window=prevWindow;root.WebSocket=prevWS;}
});

test('notifyNetworkResume probes /api/health and automatically upgrades public or unknown socket to lan without interrupting pending RPCs', async () => {
  const {createRequire} = await import('node:module');
  const {fileURLToPath} = await import('node:url');
  const load = createRequire(import.meta.url);
  const esbuild = createRequire(load.resolve('vite'))('esbuild');
  const result = await esbuild.build({entryPoints:[fileURLToPath(new URL('../src/store/link-client.ts',import.meta.url))],write:false,bundle:true,format:'esm',platform:'neutral',mainFields:['module','main']});
  const {AgyLinkClient} = await import('data:text/javascript;base64,'+Buffer.from(result.outputFiles[0].contents).toString('base64'));
  const root=globalThis as any, prevWindow=root.window, prevWS=root.WebSocket, prevFetch=root.fetch;
  const sockets:any[]=[];
  class Socket {
    static OPEN=1; static CLOSED=3; static CONNECTING=0;
    readyState=0; protocol=''; sent:any[]=[]; offers?:string[];
    constructor(url:string,offers?:string[]){this.offers=offers;sockets.push(this);}
    close(){this.readyState=3;}
    send(data:string){this.sent.push(JSON.parse(data));}
  }
  let routeResp = 'public';
  let fetchCalls = 0;
  root.window={location:{protocol:'https:',host:'example.tail-test.ts.net:10000'},__AGY_LINK_BASE__:'/agy',setTimeout,clearTimeout,setInterval,clearInterval};
  root.WebSocket=Socket;
  root.fetch=async (url:string)=>{
    fetchCalls += 1;
    assert.ok(url.includes('/agy/api/health?_lan_probe='));
    return {
      ok: true,
      headers: new Map(routeResp === 'lan' ? [['X-Agy-Route', 'lan']] : [])
    };
  };
  const cli=new AgyLinkClient({identityKeyPair:{publicJwk:{}},clientName:'test',clientId:'test'});
  try {
    cli.connect();
    const first=sockets[0];
    first.readyState=1;first.protocol='agy-public-v1';first.onopen();await cli.sendHello();
    assert.equal(cli.routeMeter.read()?.route, 'public');

    // Public probe while still away from home -> keeps the working public WebSocket untouched
    cli.notifyNetworkResume(5);
    await new Promise((r)=>setTimeout(r, 30));
    assert.ok(fetchCalls >= 1);
    assert.equal(sockets.length, 1);

    // Move back onto home Wi-Fi -> if an RPC is in flight, defer upgrade instead of aborting RPC
    routeResp = 'lan';
    (cli as any).pendingRpc.set('in-flight-1', {
      deviceId: 'd1', method: 'brain.watch', params: {},
      resolve: ()=>{}, reject: ()=>{}, timer: 0, retried: false,
      waitingForReconnect: false, retryDeadlineTimer: null
    });
    const prevCalls = fetchCalls;
    cli.notifyNetworkResume(5);
    await new Promise((r)=>setTimeout(r, 30));
    assert.equal(fetchCalls, prevCalls, 'must not probe/interrupt while RPC is pending');
    assert.equal(sockets.length, 1);

    // Once idle, probe detects X-Agy-Route: lan and cleanly upgrades to agy-lan-v1
    (cli as any).pendingRpc.clear();
    cli.notifyNetworkResume(5);
    await new Promise((r)=>setTimeout(r, 35));
    assert.equal(sockets.length, 2);
    const second=sockets[1];
    assert.deepEqual(second.offers, routeProtocols);
    second.readyState=1;second.protocol='agy-lan-v1';second.onopen();await cli.sendHello();
    assert.equal(cli.routeMeter.read()?.route, 'lan');

    // Once on LAN, notifyNetworkResume stops probing completely
    const callsAtLan = fetchCalls;
    cli.notifyNetworkResume(5);
    await new Promise((r)=>setTimeout(r, 30));
    assert.equal(fetchCalls, callsAtLan);
  } finally {
    cli.destroy();
    root.window=prevWindow;
    root.WebSocket=prevWS;
    root.fetch=prevFetch;
  }
});

test('stalled CONNECTING sockets time out quickly, recycle on resume, and sendHello prewarms E2EE handshakes', async () => {
  const {createRequire} = await import('node:module');
  const {fileURLToPath} = await import('node:url');
  const {generateIdentityKeyPair} = await import('@agy-link/protocol');
  const load = createRequire(import.meta.url);
  const esbuild = createRequire(load.resolve('vite'))('esbuild');
  const result = await esbuild.build({entryPoints:[fileURLToPath(new URL('../src/store/link-client.ts',import.meta.url))],write:false,bundle:true,format:'esm',platform:'neutral',mainFields:['module','main']});
  const {AgyLinkClient} = await import('data:text/javascript;base64,'+Buffer.from(result.outputFiles[0].contents).toString('base64'));
  const root=globalThis as any, prevWindow=root.window, prevWS=root.WebSocket;
  const sockets:any[]=[];
  class Socket {
    static OPEN=1; static CLOSED=3; static CONNECTING=0;
    readyState=0; protocol=''; sent:any[]=[]; closed=false;
    constructor(_url:string,_offers?:string[]){sockets.push(this);}
    close(){this.closed=true;this.readyState=3;}
    send(data:string){this.sent.push(JSON.parse(data));}
  }
  root.window={location:{protocol:'https:',host:'example.tail-test.ts.net:10000'},__AGY_LINK_BASE__:'/agy',setTimeout,clearTimeout,setInterval,clearInterval};
  root.WebSocket=Socket;

  const clientKp = await generateIdentityKeyPair();
  const privateKey = await crypto.subtle.importKey(
    'jwk',
    { ...clientKp.privateJwk, key_ops: ['deriveKey', 'deriveBits'] },
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveKey', 'deriveBits']
  );
  const devKp = await generateIdentityKeyPair();
  const cli=new AgyLinkClient({
    identityKeyPair:{publicJwk:clientKp.publicJwk},
    privateKey,
    clientName:'test',
    clientId:'cli-prewarm'
  });
  (cli as any).connectTimeoutMs = 30;
  try {
    cli.setDevices([{
      deviceId:'dev-1',
      deviceName:'Mac mini',
      platform:'darwin',
      publicJwk:devKp.publicJwk,
      safetyCode:'123456',
      pairedAt:new Date().toISOString()
    }]);

    // 1. Stalled CONNECTING socket is aborted cleanly on connectTimeoutMs without hanging 60s
    cli.connect();
    const s0 = sockets[0];
    assert.equal(s0.readyState, 0);
    await new Promise((r)=>setTimeout(r, 45));
    assert.equal(s0.closed, true);

    // 2. Foreground resume recycles a socket stuck in CONNECTING past timeout threshold
    await new Promise((r)=>setTimeout(r, 260));
    assert.ok(sockets.length >= 2);
    const sCur = sockets[sockets.length - 1];
    (cli as any).connectStartedAt = Date.now() - 100;
    const prevCount = sockets.length;
    const resumeP = cli.ensureAliveAndResume(10);
    assert.ok(sockets.length > prevCount, 'stalled CONNECTING socket should be replaced on resume');

    // 3. Once socket opens and sends client.hello, hs hello handshake is pipelined immediately
    const liveSock = sockets[sockets.length - 1];
    liveSock.readyState = 1;
    liveSock.protocol = 'agy-public-v1';
    liveSock.onopen();
    await cli.sendHello();
    assert.equal(await resumeP, true);
    await new Promise((r)=>setTimeout(r, 30));
    const hasRoutedHandshake = liveSock.sent.some((m:any)=>m.kind==='routed' && m.envelope?.k==='hs');
    assert.equal(hasRoutedHandshake, true, 'client.hello must prewarm device E2EE handshake');
  } finally {
    cli.destroy();
    root.window=prevWindow;
    root.WebSocket=prevWS;
  }
});
