# conductor

Plugin Claude Code dựng cơ chế **điều phối – thực thi** (orchestrator–worker) cho mọi phiên làm việc:
phiên chính chỉ chia việc, giao và kiểm tra; worker làm; reviewer kiểm trước khi kết thúc.
Việc có thể giao cho các tài khoản Claude khác (quản lý bằng `cswap`) theo quota còn lại.

## Cơ chế

| Thành phần | Làm gì |
|---|---|
| Quy tắc điều phối | Nằm trong mô tả tool `giao_viec` (luôn có trong prompt, kể cả máy có managed settings chặn `prompt.compose`); subagent `coder`/`batch` tự đánh giá: vừa sức thì làm, lớn thì chia tiếp |
| Ẩn Edit/Write ở phiên chính | Buộc giao việc sửa code; Bash ghi/sửa file ở phiên chính cũng bị từ chối |
| Tool `giao_viec` | Mặc định cho mọi việc làm thật: chọn model theo mức và tài khoản cswap còn nhiều quota nhất, chạy `cswap run N -- -p …` |
| Theo dõi worker | Chỉ ngắt khi im lặng quá lâu (treo) hoặc vượt trần; bị ngắt thì trả `session_id` + file đã đổi để làm tiếp (`tiep_phien`) |
| Nhắc review | Hết lượt mà còn code chưa qua `conductor:reviewer` thì tự gửi lượt nhắc (tối đa 2 lần) |
| Pane cây điều phối | Cây ngang trái → phải: phiên điều phối → worker CLI / subagent → subagent con; mỗi thẻ có model, tài khoản, trạng thái, thời gian, chi phí ước tính và các bước (thu gọn / mở được) |
| Lệnh `/conductor panel \| status \| on \| off \| clear` | Mở pane, xem quota, bật/tắt, xoá cây |

Pane:

```
CONDUCTOR · 2 đang chạy · 4 việc
TÀI KHOẢN · cập nhật 2' trước ↻
TK2* a@example.com                          (đậm: đang đăng nhập)
  5h còn 84% · 7d còn 86%  ↻03:00
TK3 b@example.com
  5h còn 10% · 7d còn 80%  ↻04:30           (vàng: quá ngưỡng)
TK4 c@example.com
  cần đăng nhập lại                         (đỏ)
╭ ● Điều phối · opus ──╮──┬─▶ ╭ ✓ conductor:search · haiku ╮
│ ▾ 3 bước · 4'10      │  │   │ Tìm nơi gọi om-order        │
╰──────────────────────╯  │   ╰─────────────────────────────╯
                          ├─▶ ╭ ● CLI · sonnet@TK2 ─────────╮──▶ ╭ ● conductor:search · haiku ╮
                          │   │ Sửa API om-order            │    ╰─────────────────────────────╯
                          │   │ a@example.com               │
                          │   │ ▾ 7 bước · 6'02 · ~0.12 USD │
                          │   │ ✓ Edit handler/om_order.go  │
                          │   │ ● Bash go test ./...        │
                          │   ╰─────────────────────────────╯
                          └─▶ ╭ ○ conductor:reviewer · opus ╮ …
```

Worker (`agents/`):

| Agent | Model | Quyền |
|---|---|---|
| `conductor:coder` | sonnet | Đủ (dự phòng khi `giao_viec` không giao được) |
| `conductor:reviewer` | opus | Chỉ đọc |
| `conductor:advisor` | opus | Chỉ đọc |
| `conductor:search` | haiku | Chỉ đọc |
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
| `max5h` / `max7d` | `85` / `90` | Ngưỡng quota (%) không giao thêm |
| `activePenalty` | `15` | Điểm phạt tài khoản đang đăng nhập |
| `idleMinutes` / `hardMinutes` | `5` / `90` | Phút im lặng coi là treo / trần một worker |
| `quotaRefreshMinutes` | `5` | Pane đọc quota cswap tối đa một lần mỗi chừng này phút; nút ↻, lúc giao việc và khi worker xong thì đọc ngay |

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
