# 角色模型 chunks / Character model chunks

預設角色 `.vrm` 唔入 repo。兩個方法俾模型：

1. 頁面拖放／上載自己嘅 `.vrm`（自訂上載）——唔使改 code，推薦。
2. 將 `.vrm` 切成 2MiB chunks 放呢度，名 `ww4-0.bin`、`ww4-1.bin`…，
   再喺 `client/src/App.tsx` 取消 chunk import 註解，
   並改 `server/src/actions.ts` 嘅 `WW_NAME`／`WW_SIZE`（模型 byte 數）。
   切法：`split -b 2M model.vrm ww4-` 之後將後綴改做 `-0.bin`、`-1.bin`…（順序要啱）。

The default character `.vrm` is not in this repo. Either upload your own
`.vrm` in the page (custom upload, no code change — recommended), or split
a model into 2MiB chunks here named `ww4-0.bin`, `ww4-1.bin`, …, uncomment
the chunk imports in `client/src/App.tsx`, and update `WW_NAME`/`WW_SIZE`
(model byte size) in `server/src/actions.ts`.
