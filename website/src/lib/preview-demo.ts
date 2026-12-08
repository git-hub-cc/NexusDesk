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

export function bindTimedDemo(
  button: HTMLButtonElement,
  duration: number,
  render: (elapsed: number) => void,
  options: { reducedMotion?: boolean; onPauseChange?: (paused: boolean) => void } = {},
) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let elapsed = 0;
  let started = 0;
  const elapsedNow = () => Math.min(duration, elapsed + performance.now() - started);
  const update = () => {
    const time = elapsedNow();
    render(time);
    if (time === duration) {
      clearInterval(timer);
      setDemoState(button, 'done');
    }
  };
  button.addEventListener('click', () => {
    if (button.dataset.demoState === 'playing') {
      elapsed = elapsedNow();
      clearInterval(timer);
      options.onPauseChange?.(true);
      setDemoState(button, 'paused');
      return;
    }
    if (button.dataset.demoState !== 'paused') elapsed = 0;
    options.onPauseChange?.(false);
    if (options.reducedMotion && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      elapsed = duration;
    }
    started = performance.now();
    setDemoState(button, 'playing');
    update();
    if (elapsed < duration) timer = setInterval(update, 80);
  });
  document.addEventListener('astro:before-swap', () => clearInterval(timer), { once: true });
}
