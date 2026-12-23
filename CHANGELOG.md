# Changelog

## [0.8.1](https://github.com/shimoncohen/restless/compare/app-v0.8.0...app-v0.8.1) (2026-12-23)


### 🐛 Bug Fixes

* **chart:** keep the scenario check pod out of the Service ([#38](https://github.com/shimoncohen/restless/issues/38)) ([c470abd](https://github.com/shimoncohen/restless/commit/c470abd8c54fbdf424e4e39011be1cf4f50f90ff))

## [0.8.0](https://github.com/shimoncohen/restless/compare/app-v0.7.0...app-v0.8.0) (2026-12-23)


### 🎉 Features

* fail an install or upgrade on a scenario image built for another runner ([#34](https://github.com/shimoncohen/restless/issues/34)) ([eb0b947](https://github.com/shimoncohen/restless/commit/eb0b9474635f83646729be4073f032c1c19dcda8))
* let a scenario target pick one Service port ([#36](https://github.com/shimoncohen/restless/issues/36)) ([3d14ceb](https://github.com/shimoncohen/restless/commit/3d14ceb71ab39e15963c504c38db4f568cbc4b8f))


### 🐛 Bug Fixes

* keep run form targets per environment ([#37](https://github.com/shimoncohen/restless/issues/37)) ([6a84409](https://github.com/shimoncohen/restless/commit/6a844098f9a0677b4514fb0d7a2dafcb345923c7)), closes [#32](https://github.com/shimoncohen/restless/issues/32)

## [0.7.0](https://github.com/shimoncohen/restless/compare/app-v0.6.2...app-v0.7.0) (2026-12-22)


### 🎉 Features

* find scenario targets by Service labels ([#31](https://github.com/shimoncohen/restless/issues/31)) ([cf22fbc](https://github.com/shimoncohen/restless/commit/cf22fbc20d1e2b1af93af5028af9a86de2a8b406))

## [0.6.2](https://github.com/shimoncohen/restless/compare/app-v0.6.1...app-v0.6.2) (2026-12-21)


### 🐛 Bug Fixes

* report an empty CSW source as listing no items ([#29](https://github.com/shimoncohen/restless/issues/29)) ([352242d](https://github.com/shimoncohen/restless/commit/352242d80dab696bcf99bdfea648e547487a4b28))

## [0.6.1](https://github.com/shimoncohen/restless/compare/app-v0.6.0...app-v0.6.1) (2026-12-21)


### 🐛 Bug Fixes

* copy service metrics for Services that serve no API spec ([#27](https://github.com/shimoncohen/restless/issues/27)) ([355dd39](https://github.com/shimoncohen/restless/commit/355dd3967bc9684219091e93c94639f4788ea5f7)), closes [#26](https://github.com/shimoncohen/restless/issues/26)

## [0.6.0](https://github.com/shimoncohen/restless/compare/app-v0.5.0...app-v0.6.0) (2026-12-19)


### 🎉 Features

* show run pods' memory use and warn near the limit ([#24](https://github.com/shimoncohen/restless/issues/24)) ([2bd1547](https://github.com/shimoncohen/restless/commit/2bd1547c4dbf4dfe5fdf6478e03aaace5bbbcdfc)), closes [#23](https://github.com/shimoncohen/restless/issues/23)


### 🐛 Bug Fixes

* **skills:** drop static files by extension in both HAR reader modes ([#19](https://github.com/shimoncohen/restless/issues/19)) ([9136f45](https://github.com/shimoncohen/restless/commit/9136f45539d7d8add806c7bcd108e43cf05feba6)), closes [#18](https://github.com/shimoncohen/restless/issues/18)

## [0.5.0](https://github.com/shimoncohen/restless/compare/app-v0.4.0...app-v0.5.0) (2026-12-17)


### 🎉 Features

* **scenarios:** replay browser flows at a request rate ([#17](https://github.com/shimoncohen/restless/issues/17)) ([7a4d85f](https://github.com/shimoncohen/restless/commit/7a4d85faa5ae51459a6b209f9547bb5989181241))
* **skills:** add a flow mode to the HAR reader ([#14](https://github.com/shimoncohen/restless/issues/14)) ([bc6a8fb](https://github.com/shimoncohen/restless/commit/bc6a8fba6dea65d65bc1d3142f5aa5a416e7d45b))

## [0.4.0](https://github.com/shimoncohen/restless/compare/app-v0.3.0...app-v0.4.0) (2026-12-17)


### 🎉 Features

* fail verify when a p95 goal is below the expected latency ([#11](https://github.com/shimoncohen/restless/issues/11)) ([a542daa](https://github.com/shimoncohen/restless/commit/a542daabd63620d4762b8f9a725ef7aea4869e4b))


### 📝 Documentation

* smoke-run every scenario after a deploy ([#9](https://github.com/shimoncohen/restless/issues/9)) ([aecc7de](https://github.com/shimoncohen/restless/commit/aecc7de775f3b339af3fa68e3b563eed803aae87))

## [0.3.0](https://github.com/shimoncohen/restless/compare/app-v0.2.0...app-v0.3.0) (2026-12-15)


### 🎉 Features

* let run pods pull scenario images with pull Secrets ([82cc04a](https://github.com/shimoncohen/restless/commit/82cc04ad9be61b55373bcc8996f6f54452fb7aa4))
* let run pods pull scenario images with pull Secrets ([1621305](https://github.com/shimoncohen/restless/commit/162130573e3b7f3249447e8b8d7a855491f83fc4))


### 🐛 Bug Fixes

* run the scenario repo CI checks with node as the entrypoint ([9fb63b5](https://github.com/shimoncohen/restless/commit/9fb63b5f6ce30a7f2d728410b3e87be6fea9d8c7))
* run the scenario repo CI checks with node as the entrypoint ([76a6735](https://github.com/shimoncohen/restless/commit/76a67350bc73be642c735f95f3ef50614ac4ebaa))


### 📝 Documentation

* move reference material out of the README and add a first scenario repo guide ([bc5d742](https://github.com/shimoncohen/restless/commit/bc5d742fd10a0210f0e7d20e3d6a540f4911ff30))

## [0.2.0](https://github.com/shimoncohen/restless/compare/app-v0.1.0...app-v0.2.0) (2026-12-15)


### 🎉 Features

* RESTless, AI-native API testing built on k6 ([9947565](https://github.com/shimoncohen/restless/commit/9947565d08ad11c9b989d2b0296e658f78c275b7))
