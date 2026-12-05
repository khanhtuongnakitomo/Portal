# TNE Portal Backend

REST API đặt phòng cho ba nhóm quyền `USER`, `MANAGER`, `ADMIN`, xây bằng Express 5, Prisma 7 và PostgreSQL 17.

## Kiến trúc

```text
Frontend
   │ HTTPS + Bearer access token
   ▼
Express API
   ├── Auth + RBAC
   ├── Booking/key state machine
   ├── Manager/Admin workflows
   ├── PostgreSQL email outbox + Gmail SMTP worker
   └── Prisma
         │ PostgreSQL protocol
         ▼
Supabase PostgreSQL (private schema app)
```

Frontend không truy cập database trực tiếp. Schema `app` không được expose qua Supabase Data API; migration cũng thu hồi quyền của `anon` và `authenticated` nếu các role này tồn tại.

## Chức năng

- Đăng ký sinh viên và đăng nhập bằng email/password; mật khẩu hash Argon2id.
- JWT access token và RBAC `USER`, `MANAGER`, `ADMIN`; role/status được đọc lại từ database trên mỗi request.
- `users` là superclass; mỗi tài khoản có đúng một subclass `student_profiles`, `manager_profiles` hoặc `admin_profiles`.
- Lịch phòng hỗ trợ xem ẩn danh; chỉ chủ booking hoặc staff thấy thêm thông tin chi tiết.
- User tạo booking, xem booking cá nhân, hủy và mở digital pass.
- Manager/Admin duyệt, từ chối, giao chìa, nhận lại chìa và theo dõi chìa quá hạn.
- Một state machine duy nhất: `PENDING → APPROVED → KEY_CHECKED_OUT → COMPLETED`.
- Manager/Admin đặt một khoảng block cho từng phòng; block và schedule lock được lưu trong `rooms`.
- Admin quản lý user/role/status, phòng, chính sách và audit log.
- DTO validation, Helmet, CORS allowlist, giới hạn request đăng nhập/đăng ký và health checks.
- Booking `PENDING` tạo email outbox cho từng manager đang hoạt động; worker gửi qua Gmail SMTP với retry.
- Sinh viên nhận email khi booking được duyệt hoặc bị từ chối, gồm lý do khi có. Xem [hai mẫu email](../docs/BOOKING_EMAILS.md).
- Manager/Admin có thể gửi yêu cầu cá nhân bằng `isEvent=false`, áp dụng giới hạn và chính sách tự duyệt của phòng như sinh viên. Hoạt động chính thức dùng `isEvent=true`, chỉ dành cho manager/admin. Email kết quả gửi cho chủ booking cá nhân ở mọi role.
- Row lock theo phòng và PostgreSQL exclusion constraint chống booking trùng lịch khi request đồng thời.

## Chạy local

Yêu cầu: Node.js 24.15+ (dưới 27), pnpm 11.25.x và một Supabase project. Backend chỉ dùng Supabase; không có PostgreSQL local.

Sau khi copy `.env.example`, mở `.env`:

- Dán `DATABASE_URL` (Transaction pooler, port 6543) và `DIRECT_URL` (Session pooler hoặc direct, port 5432) từ Supabase Dashboard → Connect, thêm `?schema=app` vào cả hai.
- Thay hai secret ví dụ bằng `JWT_ACCESS_SECRET` và `JWT_REFRESH_SECRET` ngẫu nhiên, khác nhau, ít nhất 32 ký tự. Không commit `.env`.
- Tùy chọn, có giá trị mặc định nên không có trong `.env.example`: `API_PREFIX` (`api/v1`), `CORS_ORIGINS` (trống; chỉ cần khi frontend gọi API từ origin khác qua `VITE_API_URL`) và `TRUST_PROXY` (xem bên dưới).

`TRUST_PROXY` mặc định là `loopback` để Express nhận IP client qua proxy Vite chạy local. Dùng `false` nếu không có reverse proxy; nếu có, đặt IP/CIDR đáng tin cậy (phân cách bằng dấu phẩy) hoặc số hop cố định. Chỉ tin proxy kiểm soát `X-Forwarded-For`, và không cho phép kết nối đi đường ngắn hơn nếu cấu hình theo số hop. Giới hạn đăng nhập là 30 lần/phút theo IP và 10 lần/phút theo cặp IP/email.

```powershell
cd backend
Copy-Item .env.example .env
pnpm install
pnpm prisma:generate
pnpm db:deploy
pnpm db:seed
pnpm start:dev
```

- API: `http://localhost:3000/api/v1`
- Hợp đồng API: [`../docs/API_HANDOFF.md`](../docs/API_HANDOFF.md)
- Liveness: `GET /api/v1/health/live`
- Readiness: `GET /api/v1/health/ready`

`db:seed` chỉ thêm phòng chuẩn và áp dụng cấu hình seed nếu chưa có cấu hình hoặc hàng mặc định của migration chưa được chỉnh. Seed không tạo tài khoản nào. Chạy lại không xóa dữ liệu và không ghi đè cấu hình đã chỉnh.

### Tài khoản và admin đầu tiên

Không có tài khoản seed, demo hay developer mode. Mọi người dùng đăng ký bằng tài khoản thật trong portal. Để tạo admin đầu tiên:

1. Đăng ký trong portal bằng email thật của bạn.
2. Chạy một lần:

   ```powershell
   pnpm user:promote <email-của-bạn> ADMIN
   ```

3. Đăng xuất rồi đăng nhập lại. Từ đó, đổi role cho người khác (ví dụ `MANAGER`) trong màn hình Admin.

`user:promote` chỉ nhận tài khoản đang `ACTIVE`, ghi audit log `USER_ROLE_CHANGED` và không đụng tới mật khẩu.

### Test

`pnpm test` chạy unit test, không cần database. `pnpm test:e2e` **xóa và tạo dữ liệu test**, nên chỉ chạy trên database dùng một lần như PostgreSQL tạm trong GitHub Actions (`.github/workflows/backend-ci.yml`). Không bao giờ chạy e2e với `DATABASE_URL` trỏ tới Supabase.

## Email thông báo qua Gmail

Backend gửi email từ một tài khoản Gmail (hoặc Google Workspace) qua SMTP `smtp.gmail.com:465` bằng **mật khẩu ứng dụng** (app password). Không cần domain riêng: email đi từ địa chỉ Gmail đó, nên Portal có thể chạy trên `*.vercel.app`.

Mặc định local và CI có `EMAIL_NOTIFICATIONS_ENABLED=false`: booking vẫn tạo các row trong `notification_outbox`, nhưng worker không gửi gì ra ngoài.

### Thiết lập tài khoản gửi (một lần)

1. Tạo một tài khoản Gmail riêng cho Portal, ví dụ `tneportal@gmail.com`. Không dùng Gmail cá nhân: ai có app password đều gửi được email dưới tên tài khoản đó.
2. Bật **2-Step Verification** cho tài khoản: <https://myaccount.google.com/signinoptions/two-step-verification>. App password chỉ có khi đã bật 2-Step Verification.
3. Tạo app password tại <https://myaccount.google.com/apppasswords>, đặt tên ví dụ `TNE Portal backend`. Google hiển thị 16 ký tự dạng `abcd efgh ijkl mnop` **một lần duy nhất**; copy ngay.
   Nếu trang báo không có tùy chọn này: kiểm tra lại 2-Step Verification, hoặc tài khoản Workspace đang bị admin tắt app password.
4. Tạo `backend/.env.local` (đã gitignore, ghi đè `.env`):

   ```dotenv
   EMAIL_NOTIFICATIONS_ENABLED=true
   GMAIL_USER=tneportal@gmail.com
   GMAIL_APP_PASSWORD=abcd efgh ijkl mnop
   EMAIL_FROM_NAME=TNE Portal
   FRONTEND_URL=http://localhost:5173
   ```

   Khoảng trắng trong app password được bỏ qua. `EMAIL_FROM_NAME` là tên hiển thị; địa chỉ gửi luôn là `GMAIL_USER` vì Gmail không cho gửi dưới địa chỉ khác. `EMAIL_REPLY_TO` (tùy chọn) là nơi nhận khi người dùng bấm Reply.
5. Khởi động lại backend. Log in `Email notification worker started` nghĩa là worker đang chạy.

### Gửi thử

1. Đăng nhập admin, đổi role một tài khoản sang `MANAGER` với email bạn đọc được (ví dụ email `@hcmut.edu.vn` của bạn). Người nhận email booking mới là mọi user `MANAGER` đang `ACTIVE`.
2. Đăng nhập bằng tài khoản sinh viên, tạo booking ở phòng không bật `autoApprove`, trong giờ mở cửa.
3. Chờ tối đa 15 giây (một chu kỳ worker). Kiểm tra Inbox **và Spam** của manager, và thư mục **Sent** của `tneportal@gmail.com`.
4. Duyệt hoặc từ chối booking: sinh viên nhận email kết quả.

Row `notification_outbox` chuyển `SENT` kèm `provider_message_id` nghĩa là Gmail đã nhận email. Nếu lỗi, xem `last_error`:

| `last_error` bắt đầu bằng | Nguyên nhân thường gặp |
| --- | --- |
| `Gmail SMTP: authentication failed` | Sai `GMAIL_USER`/`GMAIL_APP_PASSWORD`, dùng mật khẩu tài khoản thay vì app password, hoặc app password đã bị thu hồi (đổi mật khẩu Google sẽ thu hồi mọi app password). |
| `Gmail SMTP: ETIMEDOUT` / `ECONNECTION` | Mạng hoặc hosting chặn cổng 465. |
| `Gmail SMTP: ... 550` / `rejected the recipient` | Địa chỉ người nhận không tồn tại, hoặc đã vượt giới hạn gửi trong ngày. |

Worker retry với độ trễ tăng dần, tối đa `EMAIL_MAX_ATTEMPTS` lần; sửa cấu hình rồi khởi động lại backend.

### Giới hạn và lưu ý

- Gmail cá nhân gửi được khoảng 500 email/ngày (Google Workspace: 2.000/ngày), tính chung mọi cách gửi của tài khoản đó. Vượt giới hạn, Gmail tạm khóa gửi khoảng 24 giờ.
- Gmail không có idempotency key như các API email. `dedupe_key` được dùng làm `Message-ID` cố định, nên nếu hiếm hoi một email bị gửi lại sau khi mất kết nối, Gmail và nhiều client hiển thị chỉ một bản.
- Khi bật lần đầu, worker gửi cả những row `PENDING` đã tạo trước đó. Kiểm tra hàng đợi trên môi trường dùng chung trước khi bật.
- `FRONTEND_URL` tạo link `${FRONTEND_URL}/#/manager` cho manager và `${FRONTEND_URL}/#/student` cho sinh viên. Mẫu email: [BOOKING_EMAILS.md](../docs/BOOKING_EMAILS.md).
- Backend, Prisma CLI và seed đọc `.env.local` trước `.env`; biến môi trường của shell/hosting được ưu tiên cao nhất. App password chỉ nằm ở backend, không bao giờ thêm biến `VITE_...` cho nó.

### Production

Trên hosting backend, khai báo `GMAIL_USER`, `GMAIL_APP_PASSWORD` (dạng secret), `EMAIL_FROM_NAME`, `FRONTEND_URL` là URL HTTPS của Portal (ví dụ `https://tneportal.vercel.app`) và `EMAIL_NOTIFICATIONS_ENABLED=true`.

**Worker cần một tiến trình backend chạy liên tục** (Render, Railway, Fly.io, VPS...). Trên Vercel Functions, backend chỉ chạy khi có request nên vòng lặp 15 giây không chạy và email không được gửi. Frontend vẫn có thể đặt trên Vercel.

Luồng gửi:

```text
Booking PENDING + active MANAGERs
  -> notification_outbox (cùng database transaction)
  -> worker claim bằng FOR UPDATE SKIP LOCKED
  -> Gmail SMTP (smtp.gmail.com:465)
  -> SENT hoặc retry exponential tối đa EMAIL_MAX_ATTEMPTS
```

Worker chạy mỗi 15 giây và tự phục hồi row `PROCESSING` bị treo quá 5 phút. Không có mật khẩu nào được lưu trong database hoặc commit lên Git.

## Xác thực

`POST /auth/register` và `POST /auth/login` trả:

```json
{
  "accessToken": "...",
  "expiresIn": 900,
  "user": {
    "id": "uuid",
    "email": "student@school.edu.vn",
    "fullName": "Nguyen Van A",
    "studentCode": "SE123456",
    "role": "USER",
    "status": "ACTIVE"
  }
}
```

Login, register và refresh trả access token trong JSON, đồng thời đặt refresh token vào cookie `tne_refresh` (`HttpOnly`, `SameSite=Strict`, `Path=/api/v1/auth`, thêm `Secure` khi `NODE_ENV=production`). JavaScript không đọc được cookie này.

- `JWT_ACCESS_SECRET` / `JWT_ACCESS_EXPIRES_IN` (mặc định `15m`): access token gửi bằng `Authorization: Bearer`.
- `JWT_REFRESH_SECRET` / `JWT_REFRESH_EXPIRES_IN` (mặc định `7d`): refresh token. Hai secret phải khác nhau và dài ít nhất 32 ký tự. Thời lượng nhận số giây hoặc `s`/`m`/`h`/`d`.
- `POST /auth/refresh` đổi cookie lấy access token mới và **xoay vòng** refresh token. Mỗi refresh token được lưu theo `jti` trong bảng `refresh_tokens`. Dùng lại một token đã bị xoay (sau 10 giây ân hạn cho request đồng thời) bị coi là token bị đánh cắp: toàn bộ phiên đó bị thu hồi.
- Phiên đăng nhập kéo dài tối đa `JWT_REFRESH_EXPIRES_IN` kể từ lúc đăng nhập; refresh không gia hạn mốc này.
- `POST /auth/logout` thu hồi phiên và xóa cookie, luôn trả `204`.
- Nếu cấu hình `JWT_ISSUER` hoặc `JWT_AUDIENCE`, API dùng giá trị đó để ký và xác thực cả hai loại token.

JWT chỉ chứa định danh, không dùng role trong token để authorize. Middleware đọc role/status hiện tại từ database nên khóa tài khoản hoặc đổi role có hiệu lực ở request kế tiếp.

## Database v2

Các bảng nghiệp vụ:

- `users`, `student_profiles`, `manager_profiles`, `admin_profiles`
- `rooms`, `bookings`, `booking_status_history`
- `notification_outbox`, `audit_logs`, `system_settings`

Migration `20261103000000_apply_erd_v2` nâng schema v1 lên v2 và giữ dữ liệu tương thích. Migration sẽ dừng nếu một phòng đang có nhiều hơn một `room_blocks` ACTIVE, vì schema mới chỉ lưu một block trên mỗi phòng.

Quy tắc chính:

- Mỗi user phải có đúng một profile khớp `users.role`; deferred constraint trigger kiểm tra lúc commit.
- `USER` bắt buộc có `studentCode` duy nhất.
- `PENDING` có thể cạnh tranh cùng khung giờ. `APPROVED` và `KEY_CHECKED_OUT` giữ slot độc quyền.
- `REJECTED`, `CANCELLED`, `COMPLETED` không giữ slot.
- `rooms` chỉ lưu một block hiện tại/gần nhất. Muốn tạo block mới khi block hiện tại chưa kết thúc phải hủy block trước.
- Tạo booking, duyệt booking, giao chìa và tạo room block cùng dùng lock trên row `rooms` để điều phối thay đổi lịch.
- `bookings_no_firm_overlap` do migration quản lý, bảo vệ các booking `APPROVED` và `KEY_CHECKED_OUT` khỏi chồng lịch.

## Đưa database lên Supabase

1. Tạo Supabase project gần region chạy backend, ưu tiên Singapore cho ứng dụng tại Việt Nam.
2. Dùng pooled connection string cho `DATABASE_URL` và direct/session connection string cho `DIRECT_URL`.
3. Giữ tham số SSL đúng như connection string trong Dashboard.
4. Chạy `pnpm prisma:generate`, `pnpm db:deploy`, rồi `pnpm db:seed` từ máy phát hành hoặc CI. Sau đó đăng ký tài khoản thật và chạy `pnpm user:promote <email> ADMIN` một lần.
5. Không thêm schema `app` vào Data API exposed schemas và không đưa database URL vào frontend.

Supabase/PostgreSQL dùng extension `btree_gist` cho exclusion constraint. Khi Supabase thông báo nâng Postgres có yêu cầu reindex extension, làm theo hướng dẫn nâng cấp của project trước khi đưa production trở lại hoạt động.

## Endpoint chính

| Method     | Path                                      | Quyền                     |
| ---------- | ----------------------------------------- | ------------------------- |
| POST       | `/auth/register`                          | Public                    |
| POST       | `/auth/login`                             | Public                    |
| POST       | `/auth/refresh`                           | Cookie `tne_refresh`      |
| POST       | `/auth/logout`                            | Cookie `tne_refresh`      |
| GET/PATCH  | `/users/me`                               | Đã đăng nhập              |
| GET        | `/rooms`                                  | Public                    |
| GET        | `/bookings/calendar`                      | Xác thực tùy chọn         |
| POST       | `/bookings`                               | Đã đăng nhập              |
| GET        | `/bookings/me`                            | Đã đăng nhập              |
| GET        | `/bookings/:id`                           | Chủ booking/Manager/Admin |
| GET        | `/bookings/:id/pass`                      | Chủ booking/Manager/Admin |
| PATCH      | `/bookings/:id/cancel`                    | Chủ booking/Manager/Admin |
| GET        | `/manager/bookings`                       | Manager/Admin             |
| GET        | `/manager/bookings/today`                 | Manager/Admin             |
| GET        | `/manager/bookings/overdue-keys`          | Manager/Admin             |
| PATCH      | `/manager/bookings/:id/approve`           | Manager/Admin             |
| PATCH      | `/manager/bookings/:id/reject`            | Manager/Admin             |
| PATCH      | `/manager/bookings/:id/key-checkout`      | Manager/Admin             |
| PATCH      | `/manager/bookings/:id/key-return`        | Manager/Admin             |
| GET/POST   | `/manager/room-blocks`                    | Manager/Admin             |
| PATCH      | `/manager/room-blocks/:roomId/cancel`     | Manager/Admin             |
| GET        | `/admin/rooms`                            | Manager/Admin             |
| GET        | `/admin/users`                            | Admin                     |
| PATCH      | `/admin/users/:id/role`                   | Admin                     |
| POST/PATCH | `/admin/rooms...`                         | Admin                     |
| PATCH      | `/admin/settings`                         | Admin                     |
| GET        | `/admin/audit-logs`                       | Admin                     |

Xem [hợp đồng API](../docs/API_HANDOFF.md) để biết payload, quyền truy cập trường và mã lỗi.

## Kiểm tra chất lượng

```powershell
pnpm prisma:generate
pnpm lint
pnpm test --runInBand
pnpm db:deploy
pnpm test:e2e --runInBand
pnpm build
pnpm audit --prod
```

E2E test chạy toàn bộ luồng đăng ký → booking → email outbox → approve → giao/trả chìa → room block. GitHub Actions tự dựng PostgreSQL 17, chạy các migration và test trên mỗi push/PR có thay đổi backend.

## Lưu ý dependency

`pg` được khóa ở `8.18.0` trong `pnpm-workspace.yaml` do compatibility với `@prisma/adapter-pg`. Chỉ bỏ override sau khi nâng Prisma lên bản đã sửa và chạy lại migration/E2E PostgreSQL.

## Việc cần bổ sung trước production

- Email verification, quên mật khẩu và SMTP/provider của trường.
- Giới hạn request ở reverse proxy cho các deployment nhiều process hoặc instance.
- Email cảnh báo chìa quá hạn; email kết quả duyệt/từ chối cho sinh viên đã có.
- Backup, monitoring, alerting và kiểm thử restore.
- Chính sách retention dữ liệu sinh viên và phê duyệt của nhà trường.
