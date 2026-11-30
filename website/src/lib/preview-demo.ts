export type DemoState = 'idle' | 'playing' | 'paused' | 'busy' | 'done';

export function setDemoState(button: HTMLButtonElement, state: DemoState) {
  const labels = {
    idle: '播放演示',
    playing: '暂停演示',
    paused: '继续播放',
    busy: '正在演示…',
    done: '重播演示',
  };
  button.dataset.demoState = state;
  button.disabled = state === 'busy';
  button.querySelector('span')!.textContent = labels[state];
}
