// 详情页场景：包裹 game.js 的大厅选角 + 3v3 对战（独立分包，由 main.js 动态 import）
import { createGame } from '../game.js';

export function createDetail(shared, engine) {
  const game = createGame(shared, engine);
  return {
    label: '小狗CS',
    mount() { game.mount(); },
    unmount() { game.unmount(); },
    onLayout() { game.onLayout(); },
    onHide() { game.onHide(); },
    onShow() { game.onShow(); },
    update(time, dt) { game.update(time, dt); },
    input(type, x, y, event) { game.input(type, x, y, event); },
    dispose() { game.dispose(); },
    get state() { return game.state; },
  };
}
