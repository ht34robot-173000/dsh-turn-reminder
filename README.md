# dsh-turn-reminder

> 会话聊太久会提醒你开新会话 —— 给 [DSH（DeepSeek Harness）](https://github.com/deepseek-ai) 网页版用的插件。

会话越长，每次请求都要重发全部历史，token 越滚越大，越容易撞上上游 429。
这个插件数一数**当前会话里你提问了几次**，到阈值就在界面右下角挂一颗可拖动的进度药丸，
到点弹一次提醒，建议开新会话继续。

## 特性

- **按会话独立计数**，会话之间互不影响；计数落盘（`$DSH_HOME/turn-reminder.json`），重启接着走。
- **首问免计**：每个会话的第一条提问只登记、不计入 —— 它只是把话题开起来。
- **药丸可拖动**：按住拖到窗口任意位置，松手记住坐标（`localStorage`），双击回到默认位，
  窗口缩放自动拉回可视区。单击直接开关提醒。
- **1 秒轮询**：页面重新可见 / 窗口重新获得焦点时立刻拉一次，不会出现"数字停在几分钟前"。
- 阈值弹窗走 `shell.overlay`，包含「本会话清零 / 不再提醒 / 知道了」。
- 配色全走 DSH 主题令牌 `--dsw-alias-*`，浅色深色都正常。

## 安装

```sh
# link 安装（本地开发）
dsh plugin --profile desktop add C:/path/to/dsh-turn-reminder

# 或者直接在 DSH 的插件管理里指向本目录
```

装完刷新页面即可（客户端 bundle 由 HMR 重建，通常不需要重启）。

## 配置

`cordis.patch.yml` 插进 loader 后可改：

```yaml
- id: turn-reminder
  config:
    enabled: true
    threshold: 50   # 3..200，默认 50
```

阈值默认 50 是实测定的：翻遍 61 个会话的 tokenUsage 投影，上下文在 ~250k(中位)/466k(p75)/622k(p90)
就饱和（压缩在压），并不随提问次数线性膨胀；而 20 次会命中 16% 的会话，50 次只命中约 5%。

## HTTP 接口

宿主半边注册了四个路由，都做了同源校验（带 `Origin` 的请求必须同源）：

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/api/turn-reminder/state?sessionId=…` | 当前状态 `{enabled,threshold,count,dismissedUpTo,show}` |
| POST | `/api/turn-reminder/settings` | `{enabled?,threshold?}` |
| POST | `/api/turn-reminder/dismiss` | `{sessionId}` 本次已读，涨一个阈值再提醒 |
| POST | `/api/turn-reminder/reset` | `{sessionId}` 本会话清零 |

## 实现要点（改之前先看）

1. **客户端不用 `<style>` 标签，全部内联样式。**
   早先版本把 CSS 字符串塞进 `document.head`，在插件宿主里根本不生效——药丸退化成一行裸文字、
   弹窗变成挤在左上角的卡片、按钮没有底色。
2. **药丸挂在 `document.body`（或在 ShadowRoot 时挂宿主根节点）**，
   不能在 slot 里靠 `position:fixed`：`getRootNode()` 在光 DOM 里返回的是 **Document**，
   对它 `appendChild(div)` 会抛 `HierarchyRequestError`，而 effect 里抛异常会让 React 卸载整个槽位
   —— 表现是插件日志干净、界面上什么都没有。
3. 挂载失败有兜底：退化成槽位内的内联药丸，绝不拖垮槽位。

## License

MIT
