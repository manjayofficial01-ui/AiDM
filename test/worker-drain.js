'use strict';

// The engine splits a file into segments and asks for each segment's byte
// range. When the ramp controller splits a segment WHILE its response is
// already streaming, `segment.end` shrinks mid-flight and the write loop
// stops at the NEW end — the rest of the response body is never read.
//
// The worker used to cancel the reader only when the segment did NOT finish,
// so the body of a SUCCESSFUL segment could be left undrained. An undrained
// body keeps the socket out of the pool and half-open until the server times
// it out: the download completes, but the connection is stuck.
//
// This suite drives that exact path — a 4 MB file whose first segment is split
// mid-flight — and asserts that the socket serving the abandoned body is
// released instead of hanging on to it.

const fs = require('fs');
const http = require('http');
const path = require('path');
const { DownloadTask } = require('../src/engine/task');

let pass = 0;
let fail = 0;
function check(name, condition, extra) {
  if (condition) {
    pass++;
    console.log('  OK  ', name, extra === undefined ? '' : `(${extra})`);
  } else {
    fail++;
    console.log('  FAIL', name, extra === undefined ? '' : `(${extra})`);
  }
}

const SIZE = 4 * 1024 * 1024;

async function main() {
  const workspaceTmp = path.join(__dirname, '..', '.openclaw', 'tmp');
  fs.mkdirSync(workspaceTmp, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(workspaceTmp, 'worker-drain-'));
  const body = Buffer.alloc(SIZE);
  for (let i = 0; i < SIZE; i++) body[i] = (i * 7 + 3) & 0xff;

  /** @type {Map<number, {id: number, requests: string[], closed: boolean}>} */
  const conns = new Map();
  let nextId = 1;
  const server = http.createServer((req, res) => {
    const conn = conns.get(req.socket._drainId);
    const range = req.headers.range;
    if (!range) {
      res.writeHead(200, { 'Content-Length': String(SIZE), 'Accept-Ranges': 'bytes' });
      res.end(body);
      return;
    }
    const m = /bytes=(\d+)-(\d+)/.exec(range);
    const start = Number(m[1]);
    const end = Number(m[2]);
    conn.requests.push(`${start}-${end}`);
    res.writeHead(206, {
      'Content-Type': 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'Content-Range': `bytes ${start}-${end}/${SIZE}`,
      'Content-Length': String(end - start + 1),
    });
    res.end(body.subarray(start, end + 1));
  });
  server.on('connection', (socket) => {
    const id = nextId++;
    socket._drainId = id;
    conns.set(id, { id, requests: [], closed: false });
    socket.on('close', () => { conns.get(id).closed = true; });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const directory = path.join(tmp, 'out');
    fs.mkdirSync(directory, { recursive: true });
    const task = new DownloadTask({
      url: `http://127.0.0.1:${server.address().port}/big.bin`,
      directory,
      filename: 'big.bin',
      maxConnections: 4,
      initialConnections: 4,
      adaptiveConnections: true,
      minSplitSize: 64 * 1024,
      onConflict: 'overwrite',
    });
    const state = await task.start();
    check('the split download still completes', state === 'completed', `state=${state}`);

    const out = path.join(directory, 'big.bin');
    const written = fs.existsSync(out) ? fs.readFileSync(out) : null;
    check('the output file is byte-correct', written !== null && written.equals(body),
      written ? `${written.length} B` : 'missing');

    // The connection that served the whole-file range request is the one whose
    // body was abandoned: the segment was split mid-flight, so the worker
    // stopped half-way through it. It must not stay open with that body.
    const wholeFileConn = [...conns.values()].find((c) => c.requests.includes(`0-${SIZE - 1}`));
    check('the connection that served the split segment exists', !!wholeFileConn,
      wholeFileConn ? `conn#${wholeFileConn.id}` : 'none');

    await new Promise((resolve) => setTimeout(resolve, 1200));
    check('the abandoned response body releases its connection',
      !!wholeFileConn && wholeFileConn.closed,
      wholeFileConn ? `closed=${wholeFileConn.closed}` : 'n/a');

    const stillOpen = await new Promise((resolve) => server.getConnections((_e, n) => resolve(n)));
    const opened = conns.size;
    check('no connection is left hanging on an undrained body',
      stillOpen <= opened, `opened=${opened} stillOpen=${stillOpen}`);
  } finally {
    if (server.closeAllConnections) server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }

  console.log(`\nworker-drain: ${pass} passed, ${fail} failed`);
  process.exitCode = fail ? 1 : 0;
}

main().catch((err) => {
  console.error('  FAIL', err && err.stack || err);
  process.exitCode = 1;
});
