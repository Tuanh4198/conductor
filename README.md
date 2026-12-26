# conductor

Plugin Claude Code dựng cơ chế **điều phối – thực thi** (orchestrator–worker) cho mọi phiên làm việc:
phiên chính chỉ chia việc, giao và kiểm tra; worker làm; reviewer kiểm trước khi kết thúc.
Việc có thể giao cho các tài khoản Claude khác (quản lý bằng `cswap`) theo quota còn lại.

## Cơ chế

| Thành phần | Làm gì |
|---|---|
| Quy tắc điều phối | Nằm trong mô tả tool `giao_viec` (luôn có trong prompt, kể cả máy có managed settings chặn `prompt.compose`); subagent `coder`/`batch` tự đánh giá: vừa sức thì làm, lớn thì chia tiếp |
| Chặn sửa code ở phiên chính | Phiên chính gọi Edit/Write/NotebookEdit vào file code trong repo thì bị từ chối (`tool.check` / `tool.call` trả deny) kèm lời nhắc giao bằng `giao_viec`; ghi vào thư mục tạm, memory, file tài liệu được phép (xem mục "Chặn ghi file ở phiên điều phối"). Subagent và worker không bị chặn; `/conductor off` tắt chặn |
| Tool `giao_viec` | Mặc định cho mọi việc làm thật: chọn model theo mức và tài khoản cswap còn nhiều quota nhất, chạy `cswap run N -- -p …` |
| Theo dõi worker | Chỉ ngắt khi im lặng quá lâu (treo) hoặc vượt trần; bị ngắt thì trả `session_id` + file đã đổi để làm tiếp (`tiep_phien`) |
| Nhắc review | Code sửa ở mức rủi ro **thường / cao** (xem "Review theo mức rủi ro") mà hết lượt chưa review (`giao_viec` `loai='review'`, hoặc `conductor:reviewer` khi không giao được) thì tự gửi lượt nhắc (tối đa 2 lần). Chỉ sửa tài liệu (`.md` `.mdx` `.txt` `.rst` `.adoc`, README/CHANGELOG/LICENSE/NOTICE) thì không cần review |
| Pane cây điều phối | Cây ngang trái → phải: phiên điều phối → worker CLI / subagent → subagent con; mỗi thẻ có model, tài khoản, trạng thái, thời gian, chi phí ước tính và các bước (thu gọn / mở được) |
| Mở lại / reload | Cây giữ theo hội thoại, nhật ký việc đã giao trong `$.store`, nút ▶ làm tiếp, tool `viec_da_giao` (xem mục "Mở lại / reload") |
| Lệnh `/conductor panel \| status \| on \| off \| afk [on\|off] \| clear \| don \| update \| reload` | Mở pane, xem quota, bật/tắt, chế độ AFK, xoá cây, dọn việc xong, cập nhật (tự nạp lại), nạp lại plugin |
| Chế độ AFK | Người dùng vắng mặt: điều phối và worker làm liên tục tới khi xong (xem mục "Chế độ AFK") |
| Khối VIỆC CHỜ | Todo list của điều phối, câu hỏi chờ người dùng, việc gián đoạn (xem mục "Dọn việc xong và VIỆC CHỜ") |

Pane:

```
CONDUCTOR  2 chạy · 4 việc · v0.8.0
🌙 AFK: tắt  📝 Mẫu việc  ▾ Mở hết  ▸ Thu hết  🧹 Dọn  👁 Ẩn mail  ⟳ Cập nhật 0.8.1   (nút nhỏ, tự xuống dòng khi pane hẹp)

TÀI KHOẢN · cập nhật 2' trước ↻
a@example.com             đang đăng nhập  ★ ưu tiên   (đậm: đang đăng nhập; bấm nút để đổi mức)
  5h còn  84% · 7d còn  86%  ↻5h 03:00
b@example.com                             · thường
  5h còn  10% · 7d còn  80%  ↻5h 04:30                 (vàng: qua ngưỡng mềm; đỏ: đã hết 100%)
                                                       (↻ là giờ đặt lại của cửa sổ căng nhất, ghi rõ 5h / 7d; thêm DD/MM khi khác ngày)
TK4                                       ⊘ không dùng  (không có email, hoặc đang ẩn mail: TK{số})
  cần đăng nhập lại                                    (đỏ)

╭ ● Điều phối · opus ─────────╮
│ a@example.com · tài khoản…  │
│ ▸ 3 bước · 4'10             │
╰─────────────────────────────╯
  ├─▶ ╭ ● CLI review · sonnet ──────╮      (việc con: xếp dọc, thụt 2, mới nhất ở trên)
  │   │ Kiểm diff om-order          │
  │   ╰─────────────────────────────╯
  └─▶ ╭ ● CLI · sonnet ─────────────╮─┬─▶ ╭ ● conductor:search ╮   (cháu: xếp ngang bên phải cha)
      │ Sửa API om-order            │ │   ╰────────────────────╯
      │ a@example.com               │ └─▶ ╭ ✓ conductor:search ╮
      │ ▸ 7 bước · 6'02 · ~0.12 USD │     ╰────────────────────╯
      ╰─────────────────────────────╯
```

Từ 0.8.0: việc con của Điều phối xếp dọc ngay dưới thẻ Điều phối (cháu vẫn xếp ngang), mới nhất lên đầu ở mọi tầng; đường nối co giãn theo chiều cao thật của hàng nên không lệch (0.8.1: VS Code không cắt được lớp chữ thừa nên chỉ vẽ đầu nhánh `├─▶` / `└─▶`, không có đường dọc); nút **👁 Ẩn mail** (`toggle-email`, lưu `$.store` khoá `hideEmail`) đổi email thành `TK{số}` / "tài khoản app Claude".

Thẻ CLI hiện email tài khoản ở dòng mờ; tiêu đề chỉ có `@TK{số}` khi tài khoản không có email. Việc `review` / `tra-cuu` / `y-kien` có nhãn riêng: `CLI review · sonnet`.

Mọi thẻ **thu gọn mặc định** (chỉ thấy tiêu đề và dòng `▸ n bước`); bấm `▸` / `▾` để mở từng thẻ. Hai nút nhỏ ở hàng nút dưới `CONDUCTOR`: **▾ Mở hết** và **▸ Thu hết**. Trạng thái các thẻ đang mở lưu trong atom `expanded` (`lasts: "transcript"`).

## Dọn việc xong và VIỆC CHỜ (0.7.0)

**🧹 Dọn** (nút `clear-done` ở hàng nút dưới `CONDUCTOR`, cạnh Mở hết / Thu hết; lệnh `/conductor don`): ẩn khỏi cây mọi nút không đang chạy: xong (`✓`), lỗi và bị ngắt (`⚠`). Giữ nút gốc, nút đang chạy và mọi nút cha của nút đang chạy (không để nút con mồ côi). Muốn bỏ riêng một nút lỗi hay bị ngắt thì bấm **×** cạnh nút đó; nút đang chạy không có ×. Cây ghi lại với `lasts: "transcript"`. Nhật ký việc không bị đụng: việc bị ngắt đã ẩn khỏi cây vẫn còn trong VIỆC TRƯỚC ĐÓ và `viec_da_giao` để làm tiếp.

**VIỆC CHỜ · n** nằm trên cây, dưới khối tài khoản và VIỆC TRƯỚC ĐÓ. `n` = việc đang làm + việc chờ + câu hỏi chờ + việc gián đoạn. Bấm tiêu đề (`pending-toggle`) để thu gọn / mở; mặc định **mở** (atom `pendingClosed`, mặc định `false`). Mỗi phần chỉ hiện khi có dữ liệu; không phần nào có dữ liệu thì cả khối ẩn.

```
▾ VIỆC CHỜ · 5
▶ Đang sửa API om-order            (đang làm, màu claude)
○ Viết test                        (chờ)
… 3 việc nữa                       (tối đa 8 dòng việc)
✓ 4 việc đã xong                   (mờ)
⚠ 1 việc gián đoạn — xem bên trên  (chi tiết + ▶ làm tiếp nằm ở VIỆC TRƯỚC ĐÓ, không lặp)
? Dùng Postgres hay MySQL?  ✓      (vàng; bấm ✓ để tự đánh dấu xong)
```

| Phần | Nguồn |
|---|---|
| Todo list | Hook `tool.call` của **`TodoWrite`** (input `{ todos: [{ content, status, activeForm }] }`): chỉ khi lời gọi thành công, chỉ phiên chính (bỏ qua subagent và worker). Ghi atom `todos` (`lasts: "transcript"`). Build 2.1.347 chỉ có kiểu input cho `TodoWrite`; `TaskCreate` / `TaskUpdate` không có kiểu input nên chưa hỗ trợ |
| Việc gián đoạn | Cùng dữ liệu với VIỆC TRƯỚC ĐÓ; VIỆC CHỜ chỉ đếm và nhắc một dòng |
| Câu hỏi chờ | Tool `cho_tra_loi` (mô tả ngay bên dưới) |

Tool `cho_tra_loi` (`them?: string[]`, `xong?: string[]`, `xoa_het?: boolean`), chỉ phiên điều phối dùng: `xoa_het` làm trước, rồi `xong` (khớp `id` `q1`, `q2`… hoặc nguyên văn, không phân biệt hoa thường), rồi `them` (bỏ câu trùng). Câu hỏi lưu trong atom `questions` (`lasts: "transcript"`, tối đa 20 câu). Trả về các câu còn mở kèm id. Quy tắc nằm trong mô tả `giao_viec` và quy tắc điều phối: hết lượt mà còn câu hỏi chờ người dùng thì gọi `cho_tra_loi them=[...]` (mỗi câu ngắn); người dùng đã trả lời hoặc câu hỏi hết hiệu lực thì gọi `cho_tra_loi xong=[id]`.

## Cập nhật plugin

- Lúc `session.start` (phiên chính, không phải worker) plugin đọc bản đang cài (`.claude-plugin/plugin.json`) và hỏi bản mới nhất ở `raw.githubusercontent.com/Tuanh4198/conductor/main/.claude-plugin/plugin.json`; kiểm khi mở phiên (mỗi lần mở một lần hỏi mạng, không đệm theo giờ; mạng lỗi thì dùng bản đã lưu ở `$.store` khoá `latestVersion`).
- Có bản mới hơn (so semver) thì hàng nút hiện **⟳ Cập nhật x.y.z**; không có thì chỉ có `vx.y.z` mờ ở dòng `CONDUCTOR`.
- Bấm nút (hoặc gõ `/conductor update`) chạy `claude plugin marketplace update conductor` rồi `claude plugin update conductor@conductor` (mỗi lệnh tối đa 120 giây), hiện "⏳ đang cập nhật…". Xong: toast "Đã cập nhật lên x.y.z, đang nạp lại plugin…" và plugin tự chạy lệnh built-in `/reload-plugins` (`$.command.run({ command: 'reload-plugins' })`), không cần Reload Window. Nếu nạp lại bị từ chối / lỗi: nút đổi thành `↻ Reload để áp dụng` (bấm để gọi lại `/reload-plugins`; vẫn lỗi thì toast hướng dẫn Reload Window hoặc mở phiên mới). Cập nhật lỗi: toast lỗi ngắn, nút còn để thử lại. `/conductor reload` chỉ nạp lại plugin.

## Tiết kiệm token tài khoản điều phối

Từ 0.6.0, review / tra cứu / ý kiến thứ hai cũng chạy bằng worker CLI trên các tài khoản cswap khác (qua `giao_viec`), thay vì subagent chạy ngay trong phiên điều phối. `giao_viec` có tham số `loai`:

| `loai` | Dùng cho | Quyền | `muc` mặc định | Subagent thay thế (chỉ khi không giao được) |
|---|---|---|---|---|
| `lam` (mặc định) | Sửa code, việc hàng loạt, phân tích dài | Sửa được khi `cho_sua=true` | `thuong` | `conductor:coder` / `conductor:batch` |
| `review` | Kiểm `git diff` + `git diff --cached` + file mới; trả danh sách theo mức, `file:dòng` hoặc "Không thấy lỗi" | Luôn chỉ đọc (bỏ qua `cho_sua`) | Theo rủi ro cộng dồn: cao → `kho`, còn lại → `thuong` | `conductor:reviewer` |
| `tra-cuu` | Tìm code, đọc tài liệu, khảo sát repo | Luôn chỉ đọc | `nhe` | `conductor:search` (chỉ cho tra cứu rất nhỏ, 1–2 lệnh grep / đọc) |
| `y-kien` | Ý kiến thứ hai cho quyết định khó / kiến trúc | Luôn chỉ đọc | `kho` | `conductor:advisor` |

- `muc` và `cho_sua` không còn bắt buộc (chỉ `viec`). `review` thành công (worker báo "xong") thì xoá "chưa review" và reset lượt nhắc, như khi `conductor:reviewer` chạy xong.
- Brief của `review` / `tra-cuu` / `y-kien` được tự gắn lời dặn chỉ đọc ở đầu; làm tiếp phiên cũ (`tiep_phien`) thì không gắn lại.
- **Khi không giao được** (mọi tài khoản đã hết 100%, đặt "không dùng", cswap lỗi): điều phối phải **hỏi người dùng bằng AskUserQuestion** với các đáp án "Chờ tới HH:mm" (Khuyên dùng), "Dùng subagent trên tài khoản điều phối", "Đổi tài khoản"; không lặng lẽ chuyển sang subagent. Ngoại lệ: người dùng đã đồng ý dùng subagent trong hội thoại đó.
- **Worker ngang năng lực điều phối** (0.9.0): mọi worker chạy `--permission-mode auto` (bộ kiểm an toàn và deny rule của người dùng vẫn hiệu lực; không bao giờ dùng `bypassPermissions`), nên build, test, lint, git, python… chạy được như ở phiên điều phối. Việc chỉ đọc (`review`, `tra-cuu`, `y-kien`, `lam` không `cho_sua`) thêm `--disallowedTools Edit,Write,NotebookEdit` và các mẫu `Bash(git stash *)`, `Bash(git checkout *)`, `Bash(git restore *)`, `Bash(git reset *)`, `Bash(git clean *)`; brief của mọi việc chỉ đọc mang cùng một câu dặn: không sửa file kể cả qua Bash / PowerShell, không git stash / checkout / restore / reset / clean / commit, file tạm chỉ đặt trong thư mục tạm. Worker phải thử làm thật; chỉ báo "không làm được" kèm lệnh đã thử và nguyên văn lỗi; lệnh bị từ chối quyền thì báo lại, không lách. Điều phối không tự từ chối thay worker khi chưa giao thử. Cấu hình `workerPermission='acceptEdits'` trở về hành vi cũ.

### Review theo mức rủi ro (0.10.0)

Plugin tự tính rủi ro của code vừa sửa, từ lời gọi Edit / Write / NotebookEdit thành công của subagent và worker CLI, đích ghi của lệnh Bash / PowerShell trong worker (kể cả lệnh báo lỗi), và vân tay nội dung mọi file đang bẩn + HEAD chụp trước / sau khi worker chạy (nên bắt được cả file đã bẩn từ trước bị script sửa, và file worker tự commit). File tài liệu, file tạm, memory không tính.

| Mức | Khi nào | Phải làm gì |
|---|---|---|
| Cao | Đường dẫn chạm migration / `.sql`, phân quyền, đăng nhập (auth, login, session, token, keycloak…), middleware, policy, bảo mật, mã hoá, bí mật, upload / import, thanh toán, schema / prisma / alembic, CI, Dockerfile / docker-compose, helm / k8s / terraform, cấu hình môi trường, `internal/ai`, MCP | Bắt review, mặc định mức `kho` |
| Thường | Còn lại, và mọi trường hợp không xác định được (Write, NotebookEdit, `replace_all`, tạo / xoá file, worker sửa bằng lệnh hay script, worker bị treo / lỗi, làm tiếp việc dở, không chụp được git hoặc quá 400 file bẩn, repo con chụp lỗi hoặc quá 12 repo con) | Bắt review, mặc định mức `thuong` |
| Nhẹ | Tổng cộng dồn không quá `reviewNheMaxDong` dòng (mặc định 10), tối đa 2 file | Không bắt review; chạy build / test liên quan rồi báo xong |

- Rủi ro cộng dồn qua nhiều lần sửa, mức chỉ tăng; review thành công thì xoá phần sửa có trước lúc review bắt đầu, phần sửa phát sinh trong lúc review vẫn chờ review. Đặt `reviewNheMaxDong` = 0 để luôn review.
- Đường dẫn so theo từ trong tên thư mục / file: `author`, `important`, `tokens.css`, `design-tokens.ts` không bị coi là nhạy cảm. Tên thư mục làm việc không tính.
- Kết quả `giao_viec` có `cho_sua` thêm một dòng, ví dụ `Rủi ro: cao (db/migrations/001.sql) → cần review mức kho.`
- Phiên mở ở thư mục cha chứa nhiều repo con (0.11.0): plugin chụp thêm từng repo con trực tiếp (thư mục cấp 1 có `.git`), song song, chung hạn 10 giây; thư mục cha không phải repo git vẫn chụp. Vùng nhạy cảm so theo đường dẫn tính từ gốc repo con (tên repo con không tính là nhạy cảm: repo tên `auth-service` không làm mọi file thành mức cao), lý do vẫn ghi tên repo con, ví dụ `Rủi ro: cao (auth-service/db/migrations/001.sql)`. Quá 12 repo con, hoặc một repo con chụp lỗi: phần đó không xác định được, từ mức thường.
- Làm tiếp một review bị ngắt sau khi đã nạp lại plugin thì không tính là đã review (kết quả có ghi): mở review mới.
- Chưa bắt được:
  - Worker Edit nhỏ một file rồi chạy script (`gofmt`, `prettier`, `python`…) sửa thêm đúng file đó, mà lệnh không lộ đích ghi: vẫn tính theo số dòng của Edit.
  - Lệnh Bash của subagent (không phải worker CLI) không được tính.

### Tự chạy kiểm tra sau khi worker sửa code (0.11.0)

Việc `giao_viec` loai `lam` + `cho_sua` mà worker xong bình thường và git báo có file code đổi trong repo đã khai thì plugin tự chạy kiểm tra (build, tsc…) khớp các file đổi. Lệnh **chỉ** lấy từ file ở máy người dùng `~/.claude/conductor-checks.json`, không bao giờ từ file trong repo (repo lạ không khiến plugin chạy lệnh):

```json
{ "repos": [ { "path": "C:/.../phoenix-goods-operation", "checks": [
  { "name": "go build", "when": "backend/", "ext": [".go"], "cwd": "backend", "run": ["go", "build", "./..."], "timeoutMinutes": 5 },
  { "name": "tsc", "when": ["web/"], "cwd": "web", "run": ["node", "node_modules/typescript/bin/tsc", "-b"] }
] } ] }
```

- `when`: tiền tố đường dẫn trong repo (chuỗi hoặc mảng), bỏ trống = mọi file; `ext`: đuôi file (để `web/` không kích hoạt kiểm tra Go). `run` là argv, không qua shell; `cwd` là thư mục con tính từ gốc repo (tuyệt đối, dạng `C:foo` hoặc có `..` là lỗi cấu hình); `timeoutMinutes` mặc định 5, tối đa 10, và không vượt thời gian còn lại của trần `hardMinutes` (hết trần thì dừng, ghi "hết trần thời gian của việc", không trả worker). Trên Windows `npx` / `npm` là file `.cmd` nên không chạy trực tiếp được: gọi `node` với đường dẫn script như ví dụ.
- Output của lệnh kiểm tra được đưa vào kết quả `giao_viec` và lời nhắc gửi worker: lệnh kiểm tra không được in bí mật (token, mật khẩu, biến môi trường).
- Không xác định được file đổi thì chạy mọi kiểm tra của repo mà lời gọi Edit / Write chạm tới. Chỉ đổi tài liệu thì không chạy. Kiểm tra của cùng một repo không chạy chồng nhau.
- Quá hạn luôn tính là "không chạy được", không phải lỗi code. Lỗi thật thì trả lại đúng worker đó (`--resume`, cùng tài khoản, cùng model) kèm tên kiểm tra, lệnh, mã thoát, khoảng 4000 ký tự cuối output; dặn sửa đúng lỗi, không tắt / nới kiểm tra, lỗi có sẵn thì nói rõ; kết quả giữ tóm tắt gốc của worker ở đầu, nối "Vòng sửa N: …" phía sau. Tối đa 2 vòng; vòng sửa vẫn tính rủi ro, bước, chi phí, quota và trần thời gian chung của việc; vòng sửa treo / lỗi thì xử lý như worker treo / lỗi.
- Không chạy được lệnh (không tìm thấy, quá hạn, hết trần thời gian của việc): báo "không chạy được … CHƯA KIỂM CHỨNG, báo người dùng" (liệt kê cả kiểm tra chưa kịp chạy), không trả worker; còn dưới 60 giây của trần thì không mở vòng sửa mới. Kiểm tra CHƯA ĐẠT thì nút cây và nhật ký hiện lỗi (state `err`, kết quả có dòng "Kiểm tra: …" rút gọn). Có việc `cho_sua` khác đang chạy ở thư mục lồng với repo (hoặc không rõ thư mục): chỉ báo, kèm "có việc khác đang sửa cùng repo".
- Kết quả `giao_viec` thêm dòng `Kiểm tra: đạt (go build, tsc)`, `Kiểm tra: CHƯA ĐẠT sau 2 lần sửa: tsc (exit 2)` kèm đuôi output (việc chưa được báo xong), `Kiểm tra: chưa khai cho repo X (~/.claude/conductor-checks.json)`, hoặc câu lỗi khi file cấu hình hỏng (không chặn việc). Trong lúc kiểm tra, cây và dòng trạng thái hiện bước "Kiểm tra", việc vẫn tính là đang chạy.
- Tắt bằng cấu hình `autoCheck` = false. Việc AFK đi cùng đường này.

### Mẫu giao việc (0.10.0)

Nút **📝 Mẫu việc** trên pane hoặc lệnh `/conductor mau` điền sẵn bốn dòng `Mục tiêu:`, `Xong khi:`, `Không được đụng:`, `Cách kiểm tra:` vào ô nhập, **không gửi**; chữ đang gõ dở được giữ nguyên, mẫu nối vào sau. Giao diện không cho điền ô nhập thì nút chép mẫu vào clipboard (không được nữa thì toast chỉ cách gõ lệnh), còn lệnh trả mẫu dạng văn bản để chép.

Brief điều phối viết cho worker cũng luôn đủ bốn mục này. Bạn thiếu mục nào thì điều phối tự suy từ yêu cầu và quy ước repo, ghi ra trong brief; chỉ hỏi khi đoán sai sẽ tốn công làm lại.

### Câu hỏi cho người dùng (0.9.0)

Mọi chỗ cần người dùng quyết định: hỏi bằng tool **AskUserQuestion**, mỗi câu 2–4 đáp án cụ thể bấm được, đáp án khuyên dùng đứng đầu và ghi "(Khuyên dùng)", gom tối đa 4 câu một lần; không viết câu hỏi trơn ở cuối câu trả lời. Điều có mặc định hợp lý thì tự chọn và làm. Worker (chạy `-p`) không hỏi được: trả câu hỏi kèm đáp án đề xuất trong kết quả, điều phối đưa lên AskUserQuestion. `cho_tra_loi` chỉ còn dùng để ghi nhớ câu hỏi khi AskUserQuestion không dùng được hoặc người dùng bỏ qua / hoãn.

### Chế độ AFK (0.9.0)

Bật khi muốn giao một việc dài rồi rời máy: điều phối và worker làm liên tục tới khi xong hoặc hết việc làm được, rồi thảo luận với bạn sau.

- **Bật / tắt**: nút `🌙 AFK: tắt` / `🌙 AFK: bật` đầu hàng nút của pane, hoặc `/conductor afk [on|off]` (không tham số thì đảo). Đang bật thì có dòng mờ: đã chạy bao lâu, số lượt tự tiếp, hoặc "chờ quota tới HH:mm". Trạng thái theo phiên, mặc định tắt, không mang sang phiên khác; reload plugin giữa chừng vẫn giữ. `/conductor off` tắt luôn AFK.
- **Cách dùng**: bật AFK, gõ yêu cầu như bình thường. Quy tắc AFK được gắn kèm tin nhắn của bạn (không đổi system prompt, giữ prompt cache): lập TodoWrite, giao worker song song, chủ động làm hết phần làm được. Chỗ cần chốt mà dễ đảo ngược thì chọn giả định hợp lý, làm luôn và ghi lại; chỉ bỏ qua phần mà đoán sai thì gây hại hoặc khó đảo ngược. Việc cần chốt gom vào `cho_tra_loi`, tới cuối mới hỏi. Mỗi phần xong phải chạy build / test, và review nếu rủi ro thường / cao.
- **Tự tiếp**: mỗi khi lượt của điều phối kết thúc, plugin gửi lời nhắc "tiếp tục phần còn lại" (gộp nhắc review nếu còn code chưa review). Còn subagent / việc nền chạy thì không nhắc ngay mà đặt mốc dự phòng 10 phút: tới mốc mà phiên rảnh, không có lượt mới thì tự tiếp (subagent còn chạy thì gia hạn, tối đa 60 phút). Đang trong lượt thì nhịp phút không gửi lời nhắc (không có hai lời nhắc chồng nhau); gửi lời nhắc lỗi thì thử lại sau 1, 5, 15 phút rồi tắt AFK. Khi AFK bật, chốt chặn kết thúc (Stop) cho qua vì lời nhắc tự tiếp đã gộp nhắc review. Điều phối gọi `afk_xong` khi hết việc; TodoWrite còn mục dở thì lần gọi đầu bị từ chối kèm danh sách mục còn lại để làm tiếp hoặc ghi lý do kẹt, gọi lại lần hai thì cho qua (bạn gửi yêu cầu mới thì lại phải rà từ đầu). Sau đó AFK tắt, điều phối viết báo cáo (đã xong gì, kiểm tra thế nào, giả định đã tự chọn, phần chưa làm) và đưa các câu hỏi còn chờ lên AskUserQuestion.
- **Không hỏi**: khi AFK bật, AskUserQuestion ở phiên chính bị từ chối kèm lời dặn ghi câu hỏi bằng `cho_tra_loi`.
- **Hết quota**: `giao_viec` hết quota thì điều phối tự làm bằng subagent nếu tài khoản điều phối còn quota, không thì dừng lượt; plugin tự gọi tiếp lúc giờ đặt lại + 1 phút (chưa biết giờ thì 30 phút). Lượt lỗi khác: thử lại sau 1, 5, 15 phút rồi tắt AFK.
- **Phanh** (tắt AFK, toast, lý do hiện trên pane): bạn bấm Stop; hai lượt tự tiếp liền không gọi tool nào; ba lượt tự tiếp liền có gọi `giao_viec` / Agent mà không việc nào thành công (bị từ chối vì quota thì không tính); quá `afkMaxHours` (mặc định 8); bạn tắt. Gõ tin nhắn thường khi AFK bật thì AFK vẫn giữ.
- **Điều AFK không tự làm** (ghi vào câu hỏi chờ để bạn quyết): commit / push / merge / deploy (chỉ sửa file), sửa cấu hình hoặc dữ liệu production, xoá dữ liệu không do nó tạo, gửi tin / email ra ngoài, chi tiền, nới quyền, đăng nhập / đổi tài khoản; trừ khi chính yêu cầu của bạn đã cho phép rõ đúng việc đó. Quy tắc repo và tổ chức vẫn áp dụng.
- **Lưu ý**: máy không được ngủ và cửa sổ Claude Code phải mở suốt thời gian AFK (hẹn giờ và worker chạy trong tiến trình đó). Worker và subagent không chịu ảnh hưởng của AFK.

### Chặn ghi file ở phiên điều phối (0.9.0)

Chỉ chặn **ghi nội dung vào file ngoài vùng cho phép**: chuyển hướng `>` / `>>` ra file, `tee`, `sed -i`, `Set-Content` / `Add-Content` / `Out-File`, `git apply`, lệnh `patch` (ở vị trí lệnh), và Edit / Write / NotebookEdit. Trước khi dò, plugin bỏ thân heredoc và nội dung trong nháy (nên `awk '(NR>=10)'`, regex `<path[^>]*>`, email `<a@b>` trong `Co-Authored-By`, chữ `patch` trong regex grep không còn bị chặn nhầm), nhưng vẫn lấy đúng đích có nháy của chuyển hướng thật (`> "C:/x/a.ts"`). `2>&1`, `>&2`, `/dev/null`, `NUL`, `$null` không tính. Tool PowerShell dùng cùng chốt theo cú pháp PowerShell (backtick là ký tự thoát, `\` là chữ thường, khối `{ }` tách lệnh, `$x = '…'` hiểu như biến), thêm `[IO.File]::WriteAllText / WriteAllLines / WriteAllBytes / AppendAllText` khi đích là chuỗi viết thẳng. Giá trị sau `-Encoding`, `-Value`, `-Width`… không bị coi là đích; `git apply --check / --stat / --numstat` không chặn.

Chốt này là lời nhắc việc, không phải hàng rào bảo mật: lệnh lồng trong `bash -c`, `python -c`, `pwsh -Command`… không bị dò.

Không chặn nữa: `rm`, `mv`, `cp`, `mkdir`, `touch`, `git commit/restore/reset/stash/rm/mv`, `Remove-Item`, `Move-Item`… (hệ thống quyền của Claude Code đã xét các lệnh đó).

Vùng cho phép (cả Bash lẫn Edit/Write): thư mục tạm (`/tmp`, `C:/tmp`, `…/AppData/Local/Temp`, `$TEMP` / `$TMP` / `$TMPDIR` ở đầu đường dẫn), memory (`~/.claude/projects/*/memory/`), file tài liệu (như mục "Nhắc review"). Đường dẫn có `..` được chuẩn hoá trước khi xét; `/` và `\` như nhau, không phân biệt hoa thường. Đích là biến không rõ (`$OUT`) thì chặn, trừ biến gán ngay trong lệnh bằng đường dẫn thuộc vùng cho phép. Ghi vào vùng cho phép không đặt "chưa review".
- Điều phối giữ phiên của mình gọn: không tự đọc file dài, không dán nguyên báo cáo dài; giao đi rồi chỉ tóm tắt.

## Mở lại / reload

Đóng cửa sổ, reload hay mở lại hội thoại cũ thì tiến trình worker (`cswap run …`) chết theo plugin. Từ 0.5.0 plugin giữ đủ dấu vết để làm tiếp:

| Việc | Cách giữ |
|---|---|
| Cây trong pane | Atom `tree` / `expanded` ghi với `lasts: "transcript"`: mở lại hội thoại (resume / fork) thì cây trở lại trước `session.start`; `/clear` thì bắt đầu trống. Nút còn "đang chạy" mà không có tiến trình nào thì đổi thành ⚠ (bị ngắt). Mỗi giá trị tối đa 100.000 ký tự nên cây giữ 30 nút × 12 bước gần nhất |
| Nhật ký việc đã giao | `$.store` khoá `jobs`, dùng chung giữa các phiên: ≤ 60 việc mới nhất, bỏ việc quá 30 ngày. Mỗi việc có brief (600 ký tự đầu), model, tài khoản, `session_id` của worker, số bước, vài bước cuối, kết quả, file đã đổi |
| Khi ghi | Lúc bắt đầu; **ngay khi worker báo `session_id`** (dòng `system/init`, trước khi xong, để còn `tiep_phien`); tiến độ cách nhau ≥ 15 giây; lần cuối khi xong. Nhịp 30 giây làm mới `beatAt` của việc đang chạy |
| Phát hiện gián đoạn | `session.start`: việc `run` có `beatAt` cũ hơn 90 giây → `gian-doan` (việc phiên khác còn nhịp thì không đụng). `session.end` (đóng, reload, `/clear`): đánh dấu ngay các việc đang chạy ở đây |

Có việc gián đoạn của thư mục hiện tại thì hiện toast "n việc giao trước đó bị gián đoạn — xem pane Conductor" và thêm "· n việc gián đoạn" vào dòng trạng thái.

Pane có khối **VIỆC TRƯỚC ĐÓ** (chỉ hiện khi có dữ liệu của thư mục hiện tại), dưới khối tài khoản:

```
VIỆC TRƯỚC ĐÓ
⚠ Sửa API om-order
  sonnet · a@example.com · 7 bước · 12 phút trước
  ▶ làm tiếp  ✕ bỏ qua
▸ 3 việc gần đây                  (bấm để mở: ✓/✗ tên việc · model · thời gian, tối đa 5, mặc định thu gọn)
```

- **▶ làm tiếp**: gửi vào phiên một lời nhắc để điều phối gọi `giao_viec` với `tiep_phien=<session_id>` và đúng tài khoản / mức / `cho_sua` cũ. Việc chưa có `session_id` thì lời nhắc yêu cầu giao lại từ đầu kèm brief gốc (và việc cũ được đánh dấu bỏ qua). Việc làm tiếp cập nhật lại chính dòng nhật ký cũ (tìm theo `session_id`), không tạo dòng mới.
- **✕ bỏ qua**: đánh dấu `bo-qua`, việc biến khỏi khối và khỏi `viec_da_giao`.

Tool `viec_da_giao` (`chi_gian_doan?`, `tat_ca_thu_muc?`) cho điều phối đọc lại nhật ký: mặc định thư mục hiện tại, mới nhất trước, tối đa 20 việc, kèm trạng thái, model, tài khoản, `session_id`, file đã đổi, kết quả ngắn. Mô tả của `giao_viec` dặn gọi nó sau khi mở lại / reload hoặc khi người dùng hỏi đã làm gì.

## Chọn tài khoản khi giao việc

1. Loại tài khoản không dùng được (chưa đăng nhập, thiếu số liệu) và tài khoản đặt **không dùng**. Cửa sổ đã qua giờ đặt lại tính 0% (ở mọi nơi: chọn tài khoản, pane, `/conductor status`).
2. Xếp theo nhóm: **ưu tiên** trước, **thường** sau.
3. Trong nhóm, chọn tài khoản **ít dùng nhất**: điểm = max(% 5 giờ, % 7 ngày). Tài khoản đang đăng nhập bị cộng `activePenalty` (mặc định 15) để dành quota cho phiên chính.
4. `max5h` / `max7d` là **ngưỡng mềm**: ưu tiên tài khoản dưới ngưỡng; không còn ai dưới ngưỡng thì **vẫn giao** cho tài khoản còn thật (5 giờ < 100% và 7 ngày < 100%), lý do ghi "sắp hết: 5 giờ còn x%, 7 ngày còn y%".
5. Mọi tài khoản được phép đã hết 100% → đọc lại cswap **một lần** (bỏ TTL, vẫn tôn trọng lùi / khoá / 60 giây từ lần thử gần nhất) rồi chọn lại; vẫn không có thì `giao_viec` báo "Không giao được" kèm từng tài khoản: cửa sổ nào hết, % còn lại mỗi cửa sổ, giờ đặt lại của đúng cửa sổ chặn (giờ Việt Nam, thêm DD/MM khi khác ngày), số đo cách đây mấy phút; tài khoản cần đăng nhập lại / đặt không dùng cũng nêu.
6. Chỉ định `tai_khoan` thì dùng đúng tài khoản đó, bỏ qua mức ưu tiên (vẫn phải dùng được).

Đặt mức ưu tiên: bấm nút cuối dòng 1 của từng tài khoản trong pane, mỗi lần bấm đổi vòng **· thường → ★ ưu tiên → ⊘ không dùng → · thường**. Mức lưu bằng `$.store` của plugin, giữ qua các phiên. Kết quả `giao_viec` ghi lý do chọn, ví dụ `tài khoản 2 (a@example.com): ưu tiên · 5 giờ 45%, 7 ngày 23%`.

Worker (`agents/`):

| Agent | Model | Quyền |
|---|---|---|
| `conductor:coder` | sonnet | Đủ (dự phòng khi `giao_viec` không giao được và người dùng đồng ý) |
| `conductor:reviewer` | opus | Chỉ đọc (dự phòng cho `loai='review'`) |
| `conductor:advisor` | opus | Chỉ đọc (dự phòng cho `loai='y-kien'`) |
| `conductor:search` | haiku | Chỉ đọc (tra cứu rất nhỏ, hoặc dự phòng cho `loai='tra-cuu'`) |
| `conductor:batch` | haiku | Đủ (dự phòng) |

## Gắn agent: tự phát hiện, cấu hình chỉ để chỉnh

| Thứ | Cách gắn |
|---|---|
| Tài khoản worker | Tự đọc từ `cswap list --json`. Thêm: `cswap add`; loại khỏi việc giao: `cswap disable <số>` |
| Subagent (của plugin, của bạn, built-in) | Tự hiện trong cây khi được spawn; thêm agent mới chỉ cần thêm file vào `agents/` hoặc `~/.claude/agents/` |
| Worker CLI | Tự hiện khi `giao_viec` chạy, kèm từng bước đọc từ luồng output |

Cấu hình (`userConfig`, sửa trong `/config` hoặc `pluginConfigs.conductor` của settings):

| Khoá | Mặc định | Ý nghĩa |
|---|---|---|
| `openPanel` | `true` | Tự mở pane khi bắt đầu phiên |
| `modelNhe` / `modelThuong` / `modelKho` | `haiku` / `sonnet` / `opus` | Model theo mức việc |
| `max5h` / `max7d` | `85` / `90` | Ngưỡng mềm (%): tài khoản dưới ngưỡng được ưu tiên; qua ngưỡng vẫn giao nếu chưa hết 100% |
| `reviewNheMaxDong` | `10` | Số dòng đổi tối đa (cộng dồn) của thay đổi nhẹ không cần review; `0` = luôn review |
| `afkMaxHours` | `8` | Chế độ AFK tự tắt sau chừng này giờ |
| `workerPermission` | `auto` | Chế độ quyền của worker: `auto` (mặc định) hoặc `acceptEdits` (hành vi cũ); giá trị khác coi là `auto` |
| `activePenalty` | `15` | Điểm phạt tài khoản đang đăng nhập |
| `idleMinutes` / `hardMinutes` | `5` / `90` | Phút im lặng coi là treo / trần một worker |
| `quotaRefreshMinutes` | `15` | Quota cswap đọc tối đa một lần mỗi chừng này phút (+ lệch ngẫu nhiên ≤ 20%), dùng chung giữa các cửa sổ; xem mục "Đọc quota" |

## Đọc quota (từ 0.8.2)

`cswap list --json` hỏi endpoint usage cho mọi tài khoản đã cũ; nhiều cửa sổ gọi dồn thì bị 429. Plugin giữ một bản quota **dùng chung giữa các phiên** (`$.store` khoá `quotaCache`):

- Bản còn mới (TTL `quotaRefreshMinutes`, mặc định 15 phút, cộng lệch ngẫu nhiên ≤ 20%) thì mọi phiên dùng lại, không gọi cswap. Mỗi lúc chỉ một phiên được gọi (khoá ghi có version, hết hạn sau 130 giây nếu phiên chết). Nút ↻ chạy thêm `cswap list` (bỏ kết quả) trước `cswap list --json` để cswap làm mới usage.
- `giao_viec`, `/conductor status`, mở phiên và khi worker xong đều dùng bản chung, không ép đọc; chỉ đọc khi quá TTL và không đang lùi.
- Nút ↻ ép đọc tối đa một lần mỗi 60 giây (tính từ lần thử gần nhất của mọi phiên) và không đọc khi đang lùi (toast giờ thử lại).
- cswap báo lỗi / 429 / số liệu không làm mới được (`usageError`, `usageAgeSeconds` > 15 phút) thì lùi 5 → 10 → 20 → 40 → 60 phút (hoặc `usageRetryAt` của cswap nếu dài hơn, tối đa 60 phút). Trong lúc lùi pane giữ số liệu cũ và ghi `TÀI KHOẢN · … · dữ liệu cũ · thử lại HH:mm` (giờ Việt Nam). Đọc thành công thì hết lùi.
- Số liệu cũ giữ lại khi cswap không đọc được usage (429…) chỉ dùng tới 2 giờ (`usageAt`); tài khoản đang lỗi bị cộng 20 điểm khi chọn.
- Lần đầu một bản plugin mới nạp (so với khoá `quotaCacheVersion`), bản quota cũ (cả backoff) bị xoá và `session.start` đọc cswap đúng một lần qua khoá chung.
- cswap tự có bộ nhớ đệm (`cache/usage.json`, phục vụ lại 180 giây, tự lùi theo Retry-After) nhưng không có chế độ "chỉ đọc cache", nên plugin không đọc file đó mà chỉ giảm số lần gọi.

### Quota trực tiếp, không gọi thêm API (0.9.0)

- **Worker**: dòng stream-json `rate_limit_event` (`rate_limit_info.unifiedWindows` dạng object theo tên cửa sổ hoặc mảng; bản CLI cũ chỉ có `rateLimitType` + `utilization`) ghi vào quota của đúng tài khoản worker đang chạy. `utilization` là phân số 0..1, `resetsAt` là giây unix; giá trị không hợp lệ và cửa sổ riêng theo model (`seven_day_opus`, `seven_day_sonnet`) bị bỏ qua.
- **Tài khoản đang đăng nhập**: hook `session.measure` (khi `rateLimits` đổi) ghi số Claude Code đang hiển thị. Nếu giờ đặt lại 7 ngày khớp (lệch ≤ 5 phút) đúng một tài khoản khác mà không khớp tài khoản active (cswap vừa đổi tài khoản) thì ghi cho tài khoản khớp. Worker và subagent không ghi.
- Ghi vào `quotaCache` dùng chung, chỉ khi % hoặc giờ đặt lại đổi, hoặc đã quá 60 giây từ lần ghi trước. Khi gộp kết quả cswap, cửa sổ nào có số trực tiếp đo sau số cswap thì giữ số trực tiếp (status / email / active vẫn từ cswap). Pane ghi "cập nhật X' trước" theo số đo mới nhất.

## Cài đặt

Yêu cầu: Claude Code ≥ 2.1.347 (hooks module), `cswap` đã thêm các tài khoản. Pane hiện trên terminal, app desktop và VS Code.

Tại dấu nhắc của một phiên terminal:

```
/plugin install conductor --marketplace Tuanh4198/conductor
```

Từ shell:

```
claude plugin install conductor --marketplace Tuanh4198/conductor
```

Trong app desktop: bấm + cạnh ô nhập → Plugins → Add marketplace `Tuanh4198/conductor` → Add plugin.

Repo riêng tư: máy cài phải có quyền đọc repo và đã có git credential cho github.com.

## Phát triển

```
claude --plugin-dir <đường dẫn tới thư mục này>   # chạy thử không cần cài
claude plugin validate .                          # kiểm manifest + module
claude plugin test .                              # chạy tests/
```
