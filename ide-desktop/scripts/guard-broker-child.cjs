'use strict';
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const readline = require('node:readline');

async function main() {
  const { createGuardConfirmationBroker } = await import(pathToFileURL(path.join(process.argv[2], 'dist', 'src', 'cli', 'guardConfirmationBroker.js')).href);
  const sessionId = `sess_guard_fixture_${process.pid}`;
  const emit = event => process.stdout.write(`${JSON.stringify({ ...event, sessionId })}\n`);
  let broker;
  let expired = false;
  let responseCount = 0;
  readline.createInterface({ input: process.stdin }).on('line', line => {
    const command = JSON.parse(line);
    if (command.type === 'shutdown') {
      broker?.close();
      process.exit(0);
    }
    if (command.type === 'cancel') {
      broker?.cancelAll();
      emit({ type: 'turn_done', status: 'cancelled' });
      return;
    }
    if (command.type === 'user_message') {
      expired = command.text.includes('EXPIRED_GUARD_FIXTURE');
      broker = createGuardConfirmationBroker({ sessionId, timeoutMs: expired ? 35 : 5000, emit });
      emit({ type: 'turn_start' });
      void broker.confirm({ title: '确认回执验证', question: '确认本次隔离测试选择？', options: [{ label: '继续', description: '等待子进程确认后再完成' }, { label: '取消', description: '按取消处理当前需求' }] }).then(result => {
        if (!result) {
          emit({ type: 'info', message: 'EXPIRED_GUARD_FIXTURE_READY' });
          return;
        }
        emit({ type: 'assistant_message', text: `GUARD_FIXTURE_RESOLVED:${result.selectedLabel}:responses=${responseCount}` });
        emit({ type: 'turn_done', status: 'ok' });
      });
    }
    if (command.type === 'guard_confirmation_response') {
      responseCount += 1;
      setTimeout(() => {
        if (!broker.resolveFromDesktop(command.requestId, command.selectedLabel)) emit({ type: 'info', message: 'GUARD_FIXTURE_REJECTED_EXPIRED_CHOICE' });
      }, 50);
    }
  }).on('close', () => { broker?.close(); process.exit(0); });
  emit({ type: 'bridge_ready' });
}
void main().catch(error => { console.error(error.stack || error); process.exit(1); });
