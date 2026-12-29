# Third-party notes

[LICENSE](LICENSE) reproduces the Denia upstream MIT text and historical notes, including references to other distributions. For this standalone tree, check the actual [manifest](package.json) and [lockfile](package-lock.json). This tree contains no SnowLuma distribution, SDK, MCP package, patch script or DeepSeek Harness. The optional OneBot adapter uses the protocol directly.

The core lock references `js-yaml`, `ws` and `qrcode-generator` (MIT) and `argparse` (Python-2.0). Optional development and desktop companions declare their own dependencies, including Playwright and the Model Context Protocol SDK. Packages are installed separately. Keep their license files with any copies you distribute.

The sibling [LifeSim](../lifesim/LICENSE) simulator has its own license. Models, browser installations, personal reference packs, external services and map data are supplied separately by the operator or provider. Check their terms and keep required attribution with any retrieved data.

Denia 原许可证及历史声明完整保留。当前独立版的实际依赖见清单与锁文件。可选组件、外部服务和数据各有自己的许可与使用条件。
