# 素材与署名 / Assets and notices

## 界面、背景与影片

本分支原样保留了已有界面中的以下三项素材。项目方确认三项均为自有或已获许可，允许在同一仓库中沿用。没有另行授予提取后独立分发的权利。逐项作者、创作方式、上游合同条款与仓外再授权范围未在此仓公布。原始草稿仅供设计参考，预览不会加载它们。

| 文件 | 用途 | 使用范围 |
| --- | --- | --- |
| `app/src/assets/summons.jpg` | 初见背景 | 同仓沿用 |
| `app/src/assets/arrived.jpg` | 到来后的背景及静态回退 | 同仓沿用 |
| `app/src/assets/arrive.mp4` | 初见时静音播放的到来影片 | 同仓沿用，含原始媒体流 |

The project owner has confirmed ownership or permission for continued use of these three unchanged files in this repository. No standalone redistribution permission is included. The original UI and `drafts/` have no separate general redistribution license here. Check rights before packaging the interface, its media or a generated HTML file for wider distribution.

## 字体

界面从锁定的 Fontsource 包导入下列字体。四个包的 `LICENSE` 均包含 SIL Open Font License 1.1。表中同时保留字体自身的署名信息。

| 包 | 字体文件内的署名 |
| --- | --- |
| `@fontsource/im-fell-english` 5.3.1 | © 2007 Igino Marini (www.iginomarini.com) With Reserved Font Name IM FELL English Roman / IM FELL English Italic |
| `@fontsource/im-fell-english-sc` 5.3.1 | © 2007 Igino Marini (www.iginomarini.com) With Reserved Font Name IM FELL English SC |
| `@fontsource/ma-shan-zheng` 5.3.2 | Copyright 2018 [The MaShanZheng Project Authors](https://github.com/googlefonts/mashanzheng) |
| `@fontsource/noto-serif-sc` 5.3.2 | (c) 2017-2024 Adobe (http://www.adobe.com/). |

The installed Fontsource packages supply the font files and OFL terms. The notices in the IM Fell and Noto packages also identify Google Inc. The build emits `app/dist/THIRD-PARTY.md` alongside the HTML with the bundled package licenses, including Svelte's MIT notice. Retain the file, font metadata and these credits together. The generated build is for local preview.

## 运行时与模拟素材

[Denia 的许可](../denia/LICENSE)与 [LifeSim 的许可](../lifesim/LICENSE)分别适用。LifeSim 的自有源码与 `lifesim/config/` 中的合成配置单独采用 MIT。这里没有另附地图瓦片、照片、模型权重或真实个人素材包。模拟和外部数据提供方默认关闭。第三方服务或以后自行添加的内容需另行确认适用条款。

The core licenses cover their respective components. LifeSim's MIT grant covers its own code and synthetic configuration. External services, models and assets supplied later have their own terms. See [third-party components](../denia/THIRD_PARTY.md).
