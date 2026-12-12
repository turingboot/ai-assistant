import { expect, it } from 'vitest';
import { serviceDisplay } from '../../desktop/status.mjs';

it('shows catalog import progress without claiming that the backend or WhatsApp started', () => {
  expect(serviceDisplay({ phase: 'importing', database: 'running', whatsapp: 'stopped' }, true)).toEqual({
    title: '正在导入资料包', backend: '已停止', database: '运行中', connection: '未连接',
  });
});
