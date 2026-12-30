import React from 'react';
import {
  AbsoluteFill,
  Easing,
  interpolate,
  Sequence,
  useCurrentFrame,
  useVideoConfig,
} from 'remotion';
import './promo.css';

function reveal(frame, start = 0) {
  return interpolate(frame, [start, start + 18], [0, 1], {
    easing: Easing.out(Easing.cubic),
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
}

function Rise({ delay = 0, children }) {
  const progress = reveal(useCurrentFrame(), delay);
  return (
    <div style={{ opacity: progress, transform: `translateY(${(1 - progress) * 24}px)` }}>
      {children}
    </div>
  );
}

function Brand() {
  return <div className="brand"><span className="logo" />NexusDesk</div>;
}

function Intro() {
  return (
    <>
      <Rise><Brand /></Rise>
      <Rise delay={8}><h1>{"让工作，666"}<br /><em>自成一体。</em></h1></Rise>
      <Rise delay={20}><p>代码、文件、网页和文档，尽在同一工作区。</p></Rise>
    </>
  );
}

function LogicalDemo() {
  const groups = [
    ['项目资料', '需求说明.md', '发布计划.md'],
    ['常用文档', '接口手册.pdf', '使用指南.md'],
    ['灵感收集', '界面草稿.png', '想法笔记.md'],
  ];
  return (
    <div className="demo-body logical">
      <div className="pane-label">项目文件</div>
      <div className="pane-label">逻辑分区</div>
      <div className="file-list">
        {[['docs/', '需求说明.md', '接口手册.pdf'], ['notes/', '发布计划.md', '想法笔记.md'], ['design/', '界面草稿.png', '使用指南.md']].map(
          ([folder, ...files]) => (
            <div className="folder" key={folder}>
              <strong>{folder}</strong>
              {files.map((file) => <div key={file}>{file}</div>)}
            </div>
          ),
        )}
      </div>
      <div className="group-list">
        {groups.map(([name, ...files], index) => (
          <Rise key={name} delay={16 + index * 13}>
            <div className="group"><strong>{name}</strong><span>{files.join('  ·  ')}</span></div>
          </Rise>
        ))}
      </div>
    </div>
  );
}

function BrowserDemo() {
  const frame = useCurrentFrame();
  const steps = ['打开 NexusDesk 官网', '进入安装指南', '查看 Windows 安装版本'];
  const activeStep = Math.min(steps.length - 1, Math.floor(Math.max(0, frame - 20) / 28));
  const location = activeStep === 0 ? '/' : '/docs/guide/installation/';
  return (
    <div className="demo-body browser">
      <div className="browser-page">
        <div className="address">git-hub-cc.github.io/NexusDesk{location}</div>
        <div className="page-content">
          <small>NexusDesk 官方文档</small>
          <h3>{activeStep === 0 ? '让工作，自成一体。' : '安装指南'}</h3>
          <p>{activeStep === 0 ? '面向日常开发与资料整理的 Windows 桌面工作台。' : '选择适合你的 Windows 安装版本。'}</p>
          {activeStep === 2 && <div className="versions">基础版 · 模型版 · 联机安装版 · 完整版</div>}
        </div>
      </div>
      <div className="browser-steps">
        <strong>Codex</strong>
        <p>帮我找到 Windows 安装版本。</p>
        {steps.map((step, index) => (
          <div className={index === activeStep ? 'active-step' : ''} key={step}>
            <span>{index < activeStep ? '✓' : '·'}</span>{step}
          </div>
        ))}
      </div>
    </div>
  );
}

function GraphDemo() {
  const frame = useCurrentFrame();
  const branches = ['准备内容', '检查功能', '发布资料'];
  return (
    <div className="demo-body graph">
      <div className="graph-root">发布计划</div>
      <span className="graph-stem" style={{ opacity: reveal(frame, 12) }} />
      <div className="graph-branches">
        {branches.map((label, index) => (
          <div className="graph-row" key={label} style={{ opacity: reveal(frame, 16 + index * 12) }}>
            <span className="graph-line" />
            <span className="graph-node">{label}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function Feature({ label, title, detail, Demo }) {
  return (
    <div className="feature">
      <div className="feature-copy">
        <Rise><span className="feature-label">{label}</span></Rise>
        <Rise delay={7}><h2>{title}</h2></Rise>
        <Rise delay={13}><p>{detail}</p></Rise>
      </div>
      <Rise delay={5}>
        <div className="window">
          <div className="titlebar"><span className="logo" /><span>NexusDesk / {label}</span><span>—　□　×</span></div>
          <Demo />
        </div>
      </Rise>
    </div>
  );
}

function End() {
  return (
    <>
      <Rise><Brand /></Rise>
      <Rise delay={8}><h2>你的工具，<em>你的工作流。</em></h2></Rise>
      <Rise delay={16}>
        <p className="download">下载 Windows 版</p>
        <p className="url">git-hub-cc.github.io/NexusDesk/</p>
      </Rise>
    </>
  );
}

const scenes = [
  { name: '开场', frames: 120, tone: 'blue', Content: Intro },
  {
    name: '逻辑分区', frames: 150, tone: 'purple', Content: Feature,
    props: { label: '逻辑分区', title: '资料归于一处', detail: '按任务归类文件，保留原有文件位置。', Demo: LogicalDemo },
  },
  {
    name: 'Codex 控制网页', frames: 180, tone: 'blue', Content: Feature,
    props: { label: 'Codex 控制网页', title: '描述任务，看到每一步', detail: '在工作台里查看 Codex 如何导航、点击和输入。', Demo: BrowserDemo },
  },
  {
    name: '图谱分区', frames: 150, tone: 'green', Content: Feature,
    props: { label: '图谱分区', title: '把计划梳理成图', detail: '用思维导图展开层级，看清任务之间的关系。', Demo: GraphDemo },
  },
  { name: '下载入口', frames: 150, tone: 'blue', Content: End },
];

export const promoFrames = scenes.reduce((total, { frames }) => total + frames, 0);

function Scene({ tone, Content, props, isLast }) {
  const frame = useCurrentFrame();
  const { durationInFrames } = useVideoConfig();
  const opacity = isLast ? 1 : interpolate(
    frame, [durationInFrames - 9, durationInFrames - 1], [1, 0],
    { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' },
  );
  return (
    <AbsoluteFill className={`scene ${tone}`} style={{ opacity }}>
      <div className="scene-glow" />
      <div className="scene-content"><Content {...props} /></div>
    </AbsoluteFill>
  );
}

export function Promo() {
  let from = 0;
  return (
    <AbsoluteFill className="promo">
      {scenes.map(({ name, frames, ...scene }, index) => {
        const start = from;
        from += frames;
        return (
          <Sequence key={name} name={name} from={start} durationInFrames={frames}>
            <Scene {...scene} isLast={index === scenes.length - 1} />
          </Sequence>
        );
      })}
    </AbsoluteFill>
  );
}
