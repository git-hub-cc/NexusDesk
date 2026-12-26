import { X } from "lucide-react";
import type { ChatProfile } from "@/utils/api";
import type { useChatSettings } from "./useChatSettings";

const IMAGE_MODELS = [
  ["gpt-image-2.6", "由平台映射"],
  ["gpt-image-2.6-flare", "快速迭代"],
  ["gpt-image-2.6-sunburst", "精细创作"],
];
const IMAGE_SIZES = {
  auto: "auto",
  "1:1": "1024x1024",
  "16:9": "1536x864",
  "9:16": "864x1536",
  "4:3": "1536x1152",
  "3:4": "1152x1536",
  "3:2": "1536x1024",
  "2:3": "1024x1536",
  "4:5": "1024x1280",
  "5:4": "1280x1024",
  "21:9": "1792x768",
  "3:1": "1536x512",
  "1:3": "512x1536",
};

export function imageOptions(profile: ChatProfile) {
  const imageModel = profile.imageModel ?? "gpt-image-2.6-flare";
  return {
    imageModel,
    imageSize: profile.imageSize ?? IMAGE_SIZES["1:1"], customSize: profile.customSize ?? "",
    imageCount: profile.count ?? 1, imageQuality: profile.quality ?? "",
  };
}

type Props = {
  config: ReturnType<typeof useChatSettings>;
  mode: "text" | "image";
  imageError: string;
  onClose: () => void;
};

export function ChatRequestSettings({ config, mode, imageError, onClose }: Props) {
  const { profile, group, codex, custom, update, changeGroup, problem, save } = config;
  const { imageModel, imageSize, customSize, imageCount, imageQuality } = imageOptions(profile);
  const codexName = codex?.profiles.find(item => item.id === codex.activeProfileId)?.name;
  const buttonClass = "ide-button ide-button-secondary px-3 py-1.5";
  return <section className="chat-config-panel" aria-label="对话请求设置">
    <div className="chat-config-title"><strong>{mode === "text" ? "文字对话" : "图片生成"} · 请求设置</strong><button type="button" className="chat-icon-button" title="关闭" aria-label="关闭" onClick={onClose}><X size={14} /></button></div>
    {config.loaded && <>
      <label>当前配置组<select data-allow-native-focus className="ide-control" value={group.activeId} onChange={event => changeGroup(event.target.value)}>
        <option value="codex">使用 Codex 配置（默认）</option>
        {group.profiles.map((item, index) => <option key={item.id} value={item.id}>{index + 1}. {item.name || "未命名配置"}</option>)}
      </select></label>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={buttonClass} onClick={config.add}>新增配置</button>
        <button type="button" className={buttonClass} disabled={!custom} onClick={config.remove}>删除当前配置</button>
        <button type="button" className={buttonClass} disabled={config.index <= 0} onClick={config.moveUp}>上移</button>
      </div>
      {custom ? <>
        <label>配置名称<input className="ide-control" value={profile.name} onChange={event => update({ name: event.target.value })} /></label>
        <label>API 地址<input className="ide-control" value={profile.api} onChange={event => update({ api: event.target.value })} placeholder="https://example.com/v1" spellCheck={false} /></label>
        <label>API Key<input key={profile.id} className="ide-control" type="password" value={profile.key ?? ""} onChange={event => update({ key: event.target.value })} placeholder={profile.keyConfigured && profile.key === undefined ? "已配置，输入新密钥可替换" : "可选，不继承 Codex 密钥"} autoComplete="new-password" /></label>
      </> : codex && <div className="chat-config-hint break-all">
        <div>Codex 配置组 · {codexName || "默认"}</div>
        <div>API 地址 · {codex.proxyUrl || "https://api.openai.com/v1"}</div>
        <div>API Key · {codex.apiKeyConfigured ? "已配置" : "未配置"}</div>
        {mode === "text" && <><div>模型 · {codex.model || "未配置"}</div><div>参数格式 · {codex.wireApi === "responses" ? "Responses" : codex.wireApi}</div></>}
      </div>}
        {mode === "image" ? <>
          <label>图片模型<select data-allow-native-focus className="ide-control" value={imageModel} onChange={event => update({ imageModel: event.target.value })}>
            {IMAGE_MODELS.map(([id, description]) => <option key={id} value={id}>{id}（{description}）</option>)}
            <option value="custom">自定义模型</option>
          </select></label>
          {imageModel === "custom" && <label>模型 ID<input className="ide-control" value={profile.model ?? ""} onChange={event => update({ model: event.target.value })} placeholder="填写平台提供的模型 ID" spellCheck={false} /></label>}
          <label>图片尺寸<select data-allow-native-focus className="ide-control" value={imageSize} onChange={event => update({ imageSize: event.target.value })}>
            {Object.entries(IMAGE_SIZES).map(([ratio, pixels]) => <option key={ratio} value={pixels}>{ratio === "auto" ? "自动" : `${ratio}（${pixels.replace("x", " × ")}）`}</option>)}
            <option value="custom">自定义尺寸</option>
          </select></label>
          {imageSize === "custom" && <label>宽 × 高（像素）<input className="ide-control" value={customSize} onChange={event => update({ customSize: event.target.value })} placeholder="1280x720" /></label>}
          <div className="chat-image-options">
            <label>生成数量<select data-allow-native-focus className="ide-control" value={imageCount} onChange={event => update({ count: Number(event.target.value) })}>
              {[1, 2, 3, 4].map(count => <option key={count} value={count}>{count} 张</option>)}
            </select></label>
            <label>图片质量<select data-allow-native-focus className="ide-control" value={imageQuality} onChange={event => update({ quality: event.target.value })}>
              <option value="">平台默认</option><option value="auto">自动</option><option value="low">低</option><option value="medium">中</option><option value="high">高</option>
            </select></label>
          </div>
          {imageError && <p role="alert" className="chat-config-hint">{imageError}</p>}
        </> : custom && <>
          <label>模型<input className="ide-control" value={profile.model} onChange={event => update({ model: event.target.value })} placeholder="填写模型 ID" spellCheck={false} /></label>
          <label>参数格式<select data-allow-native-focus className="ide-control" value={profile.format} onChange={event => update({ format: event.target.value })}><option value="responses">Responses（input）</option><option value="chat">Chat Completions（messages）</option></select></label>
        </>}
      <p className="chat-config-hint">{save.busy ? "正在保存…" : "自动保存，下一次请求生效。文字和图片分别选择配置组。"}</p>
    </>}
    {(problem || config.warning) && <p role="alert" className="chat-config-hint">{problem || config.warning}</p>}
  </section>;
}
