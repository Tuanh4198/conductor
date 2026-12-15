# conductor

Plugin Claude Code dựng cơ chế **điều phối – thực thi** (orchestrator–worker) cho mọi phiên làm việc:
phiên chính chỉ chia việc, giao và kiểm tra; worker làm; reviewer kiểm trước khi kết thúc.
Việc có thể giao cho các tài khoản Claude khác (quản lý bằng `cswap`) theo quota còn lại.

## Cơ chế

| Thành phần | Làm gì |
|---|---|
| Quy tắc trong system prompt | Phiên chính nhận quy tắc điều phối; subagent có thể giao tiếp nhận quy tắc tự đánh giá (vừa sức thì làm, lớn thì chia tiếp) |
| Ẩn Edit/Write ở phiên chính | Buộc giao việc sửa code cho subagent |
| Chặn kết thúc | Có code đã sửa mà `conductor:reviewer` chưa chạy thì phiên không kết thúc được |
| Tool `giao_viec` | Chọn model theo mức (`nhe`=haiku, `thuong`=sonnet, `kho`=opus) và tài khoản cswap còn nhiều quota nhất, chạy `cswap run N -- -p …` |
| Theo dõi worker | Chỉ ngắt khi im lặng 5 phút (treo) hoặc vượt trần 90 phút; bị ngắt thì trả `session_id` + file đã đổi để làm tiếp (`tiep_phien`) |
| Lệnh `/conductor on \| off \| status` | Bật/tắt, xem quota từng tài khoản |

Worker (`agents/`):

| Agent | Model | Quyền |
|---|---|---|
| `conductor:coder` | sonnet | Đủ |
| `conductor:reviewer` | opus | Chỉ đọc |
| `conductor:advisor` | opus | Chỉ đọc |
| `conductor:search` | haiku | Chỉ đọc |
| `conductor:batch` | haiku | Đủ |

Ngưỡng (đầu file `hooks/register.ts`): không giao khi quota 5 giờ ≥ 85% hoặc 7 ngày ≥ 90%; tài khoản đang đăng nhập bị cộng 15 điểm để dành cho phiên điều phối.

## Cài đặt

Yêu cầu: Claude Code ≥ 2.1.347 (hooks module), `cswap` đã thêm các tài khoản.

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
