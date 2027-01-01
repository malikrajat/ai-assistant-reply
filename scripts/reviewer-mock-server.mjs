#!/usr/bin/env node
/**
 * Zero-dependency mock AI provider for reviewers and offline testing.
 *
 * It implements the two OpenAI-compatible endpoints the extension calls:
 *   GET  /v1/models              -> lists "mock-model"
 *   POST /v1/chat/completions    -> returns a fixed sample reply
 *
 * Run:
 *   npm run review:mock
 *   node scripts/reviewer-mock-server.mjs
 *
 * Then in the extension settings choose "Custom (OpenAI-compatible)":
 *   Base URL: http://127.0.0.1:8787/v1
 *   API key:  leave empty
 *   Model:    mock-model
 *
 * Nothing leaves the machine. No API key or account is needed.
 */
import { createServer } from 'node:http';

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 8787);
const REPLY =
  process.env.MOCK_REPLY ||
  'Thanks for sharing this update — congratulations! Wishing you every success.';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, Authorization, x-api-key, anthropic-version, anthropic-dangerous-direct-browser-access',
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...CORS_HEADERS,
  });
  res.end(body);
}

const server = createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || `${HOST}:${PORT}`}`);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS_HEADERS);
    res.end();
    return;
  }

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/health')) {
    sendJson(res, 200, {
      ok: true,
      service: 'AI Reply Assistant reviewer mock provider',
      endpoints: ['/v1/models', '/v1/chat/completions'],
    });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/v1/models') {
    sendJson(res, 200, {
      object: 'list',
      data: [
        {
          id: 'mock-model',
          object: 'model',
          created: 1700000000,
          owned_by: 'reviewer-mock',
        },
      ],
    });
    return;
  }

  if (
    req.method === 'POST' &&
    (url.pathname === '/v1/chat/completions' || url.pathname === '/chat/completions')
  ) {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 2_000_000) {
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      let payload = {};
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        // Keep the default model name; the mock does not need the prompt.
      }
      const model =
        typeof payload.model === 'string' && payload.model ? payload.model : 'mock-model';
      console.log(`[mock] POST ${url.pathname} model=${model} -> fixed sample reply`);
      sendJson(res, 200, {
        id: 'chatcmpl-reviewer-mock',
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: REPLY },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 12, total_tokens: 22 },
      });
    });
    return;
  }

  sendJson(res, 404, {
    error: { message: `Not found: ${req.method} ${url.pathname}`, type: 'invalid_request_error' },
  });
});

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use. Stop the other process or run with PORT=8788.`);
  } else {
    console.error(error);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`Mock AI provider running at http://${HOST}:${PORT}/v1`);
  console.log('In the extension settings choose "Custom (OpenAI-compatible)":');
  console.log(`  Base URL: http://${HOST}:${PORT}/v1`);
  console.log('  API key:  leave empty');
  console.log('  Model:    mock-model');
  console.log('Press Ctrl+C to stop.');
});
