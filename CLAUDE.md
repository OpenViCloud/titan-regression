# CLAUDE.md

Bộ spec regression **bền** của OpenViCloud: mọi hành vi còn đúng ở release sau có một case trong [`plan.md`](plan.md) và một spec ở đây. Quy trình (ai thêm case, ai viết spec, chạy thế nào) sống ở repo `OpenViCloud/titan-ops` (private): `iteration:enhance-regression-plan` thêm case của story vào `plan.md` sau mỗi lần deploy dev; `release:regression-dev` và `release:regression-prd` (skill của titan-ops) viết spec cho case chưa có spec rồi chạy, ở sha `release-plan.md` ghim: module Dev = `yes` trên cụm dev trước khi có candidate, phần còn lại trên prd sau deploy; hai lượt cộng lại mới hết repo này. Bảng module và thứ tự: [README](README.md).

Repo này không có hệ thống nào để chạy: spec chạy bằng runner `titan-regression` (lane B: `titan-regression-b`) trong cụm (manifest ở `OpenViCloud/titan-local-cluster:base/regression-runner/`), không trên máy agent; ngoại lệ là module `site`, `run-site.sh` chạy nó trên máy agent (SITE-01, SITE-02 cần client mà Cloudflare đặt ở Việt Nam). CI chỉ chạy test của tooling (`selftest/`, `test_*.py`, `scan/test_gate.py`), typecheck mọi module (`typecheck.sh`) và phép quét lỗ hổng dùng chung của các repo code (`vulnerability-scan.yml`, `titan-ops architecture/dependency-scan.md#scan-gate`).

## Cây thư mục

```
├── README.md        # tiếng Anh: là gì, chạy thế nào, bảng module (cột Spec)
├── CLAUDE.md        # file này: luật viết spec, giả định khi chạy trên env của release
├── plan.md          # mọi case: ID, kỳ vọng, nguồn
├── run-module.sh    # một module = một job runner: nạp spec, chờ .done, chép kết quả + so sha256, xoá job và ConfigMap của nó;
│                   #   kubeconfig là tham số đầu (prd hay dev), $REGRESSION_CRONJOB chọn CronJob của lane (mặc định
│                   #   titan-regression), $REGRESSION_LANE (a, b; mặc định sequential) là nhãn ở dòng đầu log pod, ConfigMap spec riêng mỗi job (titan-regression-specs-<job>),
│                   #   cli và terraform-provider: chép binary khi BINARY_WAIT;
│                   #   $REGRESSION_GREP: chỉ test có tên khớp biểu thức chạy (runner truyền `--grep`);
│                   #   output runner vào thư mục làm việc (không commit), log control-plane + incus-worker (+ incus-worker-inventory nơi có)
│                   #   vào thư mục log, in `runner: … blob=<id>`; chép ảnh UI case (results/*.png) vào thư mục log
│                   #   rồi chạy check-screenshots.py
├── run-site.sh      # module site trên máy agent: chép site/*.ts + lib/ nó import vào <out>/work, cài @playwright/test, chạy như runner
│                   #   ($REGRESSION_GREP như runner), ghi <out>/runner.log, chép ảnh, chạy check-screenshots.py
├── check-screenshots.py  # UI case (test lái trình duyệt) phải gọi screenshot vào ${RESULTS}/<ID>-; với runner.log:
│                   #   UI case ✓ phải có <ID>-*.png — python3 check-screenshots.py <module>
├── count-cases.py   # đếm ID của plan.md với dòng ✓/✘/- của các runner.log (mở rộng dải X-01..03); qua nhiều log: fail, rồi pass, rồi skip; `<ID>(hold)` trong danh sách skip/unseen là case chờ HOLD
├── kubectl_retry.py # chạy một lệnh kubectl, thử lại khi kết nối tới API server hỏng (run-module.sh và phase4.py gọi mọi kubectl qua nó); exec chỉ gửi lại khi request chưa rời máy
├── trim-cp-log.py   # run-module.sh lọc control-plane.log: bỏ dòng info của hosting, routing, SQL command (warn/fail và log Titan giữ)
├── check-removed-fields.py   # đỏ khi spec hay lib/ còn đọc field đã rời /v1 (so hai bản api/openapi-v1.json của control plane) mà cột Spec của README không đánh dấu case
├── run-lanes.py     # xếp lịch hai lane (mỗi lane một tenant test, chạy song song): đọc lanes.json, barrier/signal/wait/external,
│                   #   từ chối lịch để hai module cùng nhóm đụng chung (ví, danh sách topup Pending) chạy chồng hoặc để bốn module lấy /64 IPv6 tách lane; --check đối chiếu lanes.json với README
│                   #   (--column dev --lanes lanes-dev*.json: kế hoạch cho cụm dev, đối chiếu cột Dev)
├── lanes.json       # module nào chạy ở lane nào, lane chờ nhau ở đâu
├── lanes-dev.json, lanes-dev-sequential.json  # cùng thứ cho cụm dev: hai lane / một lane, chỉ module có Dev = yes, max_pods 1
├── patch-job.py     # trỏ volume `specs` của một job vào ConfigMap riêng của nó, thêm env `--env NAME=VALUE` (run-module.sh dùng)
├── phase4.py        # phía agent của Phase 4 (phase4/) và của hold ở `cli/edge`, `backup/command-wait`, `backup/config-again`, `backup/restore`, `function/portal`: keys, load-key, unload-key, host-key, connect, wait, go/skip, host, step, cli10, fn-url, bak20, bak22, bak28, bak30, bak36, vm35, sample, disconnect — README §Phase 4
├── phase4_steps.py  # lệnh host của từng HOLD của phase4/ cho `phase4.py step`, và lệnh đọc host của `backup/restore` cho `phase4.py bak30` (bước nào ghi host: WRITES)
├── typecheck.sh     # tsc --noEmit --strict từng module cùng lib/, chép phẳng như runner nạp (CI chạy)
├── scan/            # gate.py: điều gì làm phép quét lỗ hổng đỏ, đọc file ngoại lệ của repo gọi; test_gate.py. Workflow dùng chung:
│                   #   .github/workflows/vulnerability-scan.yml, scan.yml chạy nó ở repo này
├── test_*.py        # test của các script trên — python3 test_count_cases.py …
├── selftest/        # test của lib không cần Playwright; ngoài lib/ vì runner chép mọi file của lib/ vào e2e/ và `testMatch`
│                   #   mặc định của Playwright chạy cả *.test.ts — node --test 'selftest/*.test.ts' (Node ≥ 22.18 tự bỏ phần
│                   #   type của TypeScript, không cài gì; dạng thư mục `node --test selftest/` không chạy)
├── lib/             # helper dùng chung, nạp cùng MỌI module
│   ├── auth.ts      #   headersOf('tenant' | 'admin'): đăng nhập trong pod, lại khi token còn < 2 phút hoặc gặp 401
│   ├── api.ts       #   gọi API, Idempotency-Key, poll tới khi current đạt đích
│   ├── edge-retry.ts  # gửi lại một lần: connect timeout (mọi method, request chưa rời runner); GET gặp socket hỏng hoặc trang HTML của edge. Ghi gặp lỗi khác thì không gửi lại
│   ├── clean-up.ts  #   cleanUp(steps) cho afterAll: chạy hết mọi bước dọn, gom lỗi, ném một lần ở cuối — một lỗi mạng không để lại quota nâng
│   ├── fixtures.ts  #   tên rg-<loại>-<lượt>, chọn cluster/template/tier theo env, tìm-hoặc-tạo network của lượt
│   ├── token.ts     #   newSecret(): bí mật token API ovc_…; callWithToken(): gọi API bằng token thay JWT
│   ├── portal-config.ts  # topUpEnabledOf(PORTAL): đọc <portal>/config.json một lần; đọc không được ⇒ ném (case đỏ, không N/A)
│   ├── meter.ts     #   meterTickMs(METER_INTERVAL_MINUTES): một tick meter của env (trống ⇒ 10 phút, mặc định của control plane); sai hình ⇒ ném
│   ├── billing-rows.ts  # billingRowsDiff(expected, shown): hàng Billing so với perVm hay perFunction như multiset (tên, số tiền); không import: selftest chạy được
│   ├── go-tests.ts  #   goMarks(output): kết quả từng test của một lần `go test -test.v`; redOutsideCases(run, cases): khi nào cả lượt đỏ; không import
│   ├── json-diff.ts #   jsonDifferences(cli, api, skip): JSON của lệnh CLI so với route (CLI-43), mảng như multiset, `[*]` trong skip; không import
│   ├── host-hold.ts #   hold(step, facts): log HOLD, chờ go-<step>/skip-<step> của Phase 4
│   ├── incus-names.ts  # incusName(prefix, id), projectOf(tenantId), phase4Key('V'|'U') đọc PHASE4_KEY_* (không import: selftest chạy được)
│   └── local-proxy.ts  # tự bật khi URL là *.localhost (cụm dev `local`: issuer Keycloak mang cổng 8080)
└── <module>/*.spec.ts
```

## Viết spec

- Spec của case nằm ở `<module>/`, **ID trong tên test** (`test('VM-03 stop từ Running', …)`), nguồn của kỳ vọng ở comment đầu test — đọc lại code ở chỗ cột **Nguồn** của `plan.md` trỏ tới. Luật ghi nguồn ở đầu `plan.md` (nguồn duy nhất của luật này): file trong repo này ghi `file:line`; repo khác ghi `<repo>:<path>` kèm tên hàm/type/method/test, **không** số dòng (trừ ref ghim một commit), mỗi ref tự mang repo (và sha nếu ghim; không khai repo một lần cho cả mục hay cả file, không viết tắt `:<line>` nối vào ref trước); doc của titan-ops (private) trong `plan.md` và trong comment spec là từ khoá `titan-ops <đường dẫn dưới docs/>#anchor`, không URL (step CI "No URL into private titan-ops"). Ref cũ còn số dòng là rủi ro chấp nhận, sửa khi chạm. Kỳ vọng không có nguồn là đoán.
- Mọi case của module có spec chạy xanh và kiểm đủ dòng của nó trong `plan.md` ở lượt release ⇒ cột **Spec** của README = `yes`: bỏ `(plan only)`, `(new spec)` hay `(extended)` của case đó; spec viết ngoài release (iteration) đổi `(plan only)` thành `(new spec)`. Spec mới hay bổ sung và dòng README vào cùng PR.
- Runner nạp **phẳng** (`/specs/*.ts`): spec import helper bằng `./auth`, không `../lib/auth`. Tên file không trùng giữa `lib/` và module.
- Mọi tài nguyên test mang tên `rg-<loại>-<lượt>` (`<lượt>` = thời điểm job bắt đầu, base36); network của lượt là `rg-net-<lượt>`, module sau tìm nó theo tiền tố. Module nào tạo thì `finally` của module đó xoá — trừ network của lượt, do `network-lifecycle` xoá; module `cleanup` quét lại.
- Hạn `maxNetworks` của tenant test (`beta-user`, `beta-user-2`) có thể không còn chỗ ngoài network của lượt ⇒ mọi module của một lane cần network dùng chung **một** network của lượt (`fixtures.ts`); network sống từ trước của tài khoản test làm `NETWORK_QUOTA_EXCEEDED` ⇒ `smoke` báo đỏ ngay, không để module sau đỏ lan.
- Mỗi test lái trình duyệt (UI case) chụp ≥ 1 ảnh `${RESULTS}/<ID>-<gì>.png` ở điểm an toàn (form đăng nhập rỗng hoặc đã qua, không token trên màn); release commit ảnh làm evidence — hàng **Ảnh UI** của `titan-ops architecture/evidence.md#evidence`.
- Tiền chỉ đụng `admin-test` hoặc hoá đơn seed của chính lượt đó. Ví `beta-user` và `beta-user-2` là dữ liệu sống lâu — đọc, không ghi (trừ ADM-08: cộng 1 ₫ có chủ ý, xem bảng dưới).
- Comment trong spec theo `titan-ops architecture/code-comments.md#what-a-comment-holds`: không mã iteration/story, không trỏ `docs/iterations/` của titan-ops.
- Commit và PR chỉ nêu người làm: không `Co-Authored-By: Claude …`, không dòng nói code viết bằng AI (`.claude/settings.json` tắt attribution).

## Dữ liệu dùng chung giữa các lane

Hai lane (`lanes.json`) chạy cùng lúc, mỗi lane một tenant test; `admin-test` và mọi thứ toàn cluster là chung. Bảng dưới là phép đọc từng spec: module nào đổi quota, trạng thái hay dữ liệu lâu dài của tenant lane (tài nguyên `rg-*` tạo rồi xoá không kể), và cái gì nó đụng mà lane kia cũng đụng. `test_run_lanes.py` đối chiếu cột lane với `lanes.json` (đúng một hàng mỗi module, đúng lane). Module mới hay đổi lane ⇒ sửa hàng ở đây cùng PR.

| Module | Lane | Đổi ở tenant của lane (trả lại nếu có ghi) | Chung giữa các lane |
|---|---|---|---|
| `smoke` | a, b | không | không |
| `catalog` | a | không | `POST /v1/admin/templates/sync` đổi alias template của cluster (chấp nhận: lane kia tạo VM từ template cùng lúc, rủi ro thấp) |
| `network` | a | tạo network của lane (một slot); NET-11, NET-24, NET-28 nâng `maxNetworks`, NET-13 đặt `maxPublicIpv6` = số network IPv6 đang có, trả lại | NET-11, NET-12 lấy /64 IPv6 từ khối của cluster |
| `firewall` | a | FW-10, FW-11, FW-15 nâng `maxNetworks` cho network thứ hai, FW-11 đặt `maxFirewallRulesPerNetwork` = 0, trả lại | không (cap 20 rule mặc định) |
| `vm` | a | VM-15 đặt `maxVms` = số VM đang đếm + 1, VM-26 đặt `maxVms` = 0, SSH-07 đặt `maxSshKeys` = số khoá đã lưu, trả lại | không |
| `vm-snapshot` | a | VMS-12 đặt `maxVmSnapshotsPerVm` = 0, trả lại | không (cap 3 mặc định) |
| `volume` | a | VOL-15 đặt `maxVolumeSnapshotsPerVolume` = 0, VOL-16 đặt `maxVolumes` = 0, trả lại | không (cap 10 mặc định) |
| `load-balancer` | a | nâng `maxNetworks`, LB-15 đặt `maxLoadBalancers` = 1, trả lại | lấy một /64 IPv6 từ khối của cluster |
| `tenant` | a | TEN-02 nâng `maxVms` thêm 1 (trả lại `maxVms` và `maxNetworks`); TEN-08 cũng vậy, đọc và trả lại cả 9 cap | đọc `/v1/tenants` (mọi tenant), chọn hàng theo id |
| `api-token` | a | không | không |
| `cli` | a | đồng ý điều khoản (bản ghi lâu dài); quota: CLI-29 nâng `maxNetworks` của `beta-user`, CLI-34 trả; job `cli/edge` (lượt prd) cũng vậy, tạo rồi xoá token API `rg-tok-edge-*` của `beta-user`; CLI-36 nâng `maxVolumes` (CLI-40 trả), CLI-42 nâng `maxNetworks` (trả ở cuối case) | CLI-30, CLI-42 mỗi case lấy một `/64` IPv6 của cluster (`same_lane`); đếm phiên SSH của `beta-user` (CLI-11; job `cli/edge` cũng vậy, `vm/ssh-sessions` đếm bằng SSH-08 và CSL-06; phiên console tính chung giới hạn) ⇒ không chạy cạnh job nào khác mở phiên SSH hay console của tenant đó (`vm`: CSL-03…CSL-05; `portal-ui`: UI-36, UI-53…UI-57 và UI-40, UI-40 mở phiên SSH khi đợi guest) |
| `contract` | a | đổi tên network của lane, trả lại | không (không đụng ví) |
| `billing` | b | đo usage trên tenant của lane | ví `admin-test` (ghi, assert đúng số); danh sách topup Pending (BIL-10 tạo một cái tạm); audit log (BIL-07 ghi một dòng); giá tier và volume offering mà nó so chi phí |
| `concurrency` | a | nâng `maxNetworks` cho network của CC-05…CC-12, trả lại | ví `admin-test` (assert đúng số, trả hoá đơn 4444 do `seed-invoices.sql` của lane b); CC-05 lấy hai /64 IPv6 từ khối của cluster, CC-06, CC-07, CC-10, CC-11, CC-12 thêm một (network IPv6 chung của chúng) khi cluster có khối |
| `admin` | a | cộng 1 ₫ vào ví tenant của lane (ADM-08), đổi rồi trả `debtCeiling`; ADM-13 nâng `maxNetworks` cho network IPv6, trả lại | danh sách topup Pending (ADM-08 đòi nút Confirm trên mọi hàng Pending); audit log của mọi tenant; giá một tier +1 rồi trả (ADM-06, tier khác với tier của `billing`); ADM-15 dừng `incus-worker` của cụm, cả `incus-worker-inventory` nơi có (`run-module.sh` làm khi `REGRESSION_WORKER_APPS` nêu Application của worker — trên prd chỉ dưới `L-x` đã duyệt, không ai làm tay; trên dev agent làm tay được; chỉ ở lượt tuần tự, không pilot; spec ở `admin/stuck-requests/`, job riêng: `run-module.sh` nạp phẳng một thư mục) — mọi lệnh của mọi tenant chờ tới khi nó chạy lại; ADM-13 lấy một /64 IPv6; ADM-21 đọc danh sách phát hiện chữ đáng ngờ của cả env (một lượt quét xen giữa đổi số đếm); ADM-22 (chỉ dev, chỉ khi `REGRESSION_GREP` nêu nó) đánh dấu một phát hiện của VM SEC-08, không trả lại, và ghi một hàng audit |
| `backup` | a | không; job `backup/command-wait` (BAK-20, ngoài `lanes.json`, chỉ ở lượt tuần tự) tạo rồi xoá một VM `rg-bak20-*` và một snapshot của nó; job `backup/config-again` (BAK-22, BAK-23, cũng ngoài `lanes.json`, chỉ ở lượt tuần tự) tạo rồi xoá một VM `rg-bak22-*` | chỉ đọc: `GET /v1/admin/backups`, `GET /v1/admin/backup-target`, `GET /v1/tenant/wallet` của lane (BAK-07); `POST /v1/admin/backup-target/test` ghi một object thử vào bucket backup (BAK-05, BAK-07); BAK-20: agent tạo Job từ CronJob `control-plane-job-backup-schedule` — một lượt lịch backup cho mọi VM, volume của mọi tenant chưa có bản hôm nay hay có bản hôm nay lỗi, cùng cấu hình cụm khi đĩa của ngày đã xong (và một cấu hình nữa cùng ngày khi mọi đĩa đã có hàng backup `Done` hay `Failed`, không cấu hình nào của ngày còn `Pending` hay `Leased` và hàng backup của một đĩa tạo sau cấu hình `Done` mới nhất) (`L-x` trên prd, tới khách thật đầu tiên); BAK-22: agent tạo hai Job từ CronJob đó, mỗi Job một lượt lịch như trên (cùng `L-x`, cùng hạn); Job thứ hai có thể xếp lượt diễn tập restore của ngày khi env bật `RestoreDrill:Enabled` và ngày đó chưa có lượt nào; lượt đó có thể chọn chính VM `rg-bak22-*` (đĩa chưa diễn tập), mà spec xoá ở cuối, nên BAK-25 của ngày đó không tìm thấy nó, lượt được lease sau lúc xoá thì hỏng khi đọc VM, và lịch không hỏi lại trong ngày; job `backup/restore` (BAK-28…BAK-36, BAK-38, BAK-39, cũng ngoài `lanes.json`, chỉ ở lượt tuần tự) đổi `maxVms` và `maxVolumes` của `beta-user` (BAK-39), tạo rồi xoá VM, volume và bản restore `rg-rs-*` của `beta-user` (cả VM và volume `rg-rs-cap-*` của BAK-39), agent tạo hai Job từ CronJob đó (`phase4.py bak28`, `phase4.py bak36`; cùng `L-x`, cùng hạn), đọc `core.usage_records` (BAK-31) và đọc host hai lần (BAK-30, chỉ đọc) |
| `portal-ui` | a | nâng `maxNetworks` (IPv6; UI-30, UI-31 thêm 1 cho network của chúng), để lại topup Pending (UI-07, UI-18; chỉ khi portal có `topUpEnabled: true`) | lấy một /64 IPv6 từ khối của cluster |
| `tenant-suspend` | a | treo tenant của lane rồi trả `Active` | không |
| `network-lifecycle` | a | xoá và tạo lại network của lane | không |
| `login-page` | a | không | realm Keycloak (chỉ đọc) |
| `cleanup` | a, b | xoá mọi `rg-*`/`tfacc-*` và function secret `TFACC_*` của tenant lane | không |
| `terraform-provider` | a | tạo network, firewall rule, SSH key, VM, volume, LB bằng token của lane (token tạo rồi xoá) | lấy một /64 IPv6 từ khối của cluster |

Ngoài bảng (bảng chỉ có module của `lanes.json`): `hostile-input` (chỉ dev, lane a) tạo rồi xoá ba token, một SSH key và một VM của tenant lane, và token cùng SSH key `rg-cross-*` của `admin-test` (`cleanup` không quét `admin-test`); `function/portal` (runner, không lane nào) tạo rồi xoá một function `rg-fn-*-ui` và một function secret `RG_*_UI` của tenant lane (`cleanup` không quét secret này: lượt bị ngắt thì xoá tay ở portal); `phase4/` (agent chạy, README §Phase 4) nâng quota của tenant lượt rồi trả; OBS-05 của `phase4/` xoá alias template của cluster (mọi tenant) tới khi sync lại.

Luật rút ra, ghi ở `lanes.json`: `billing`↔`concurrency` (cùng ví `admin-test`) và `billing`↔`admin` (cùng danh sách topup Pending: topup tạm của BIL-10 làm ADM-08 gặp một hàng Pending lạ; cùng audit log và giá tier) không chồng nhau (`exclusive`); bốn module lấy /64 IPv6 (`cli`, `load-balancer`, `portal-ui`, `terraform-provider`) ở chung một lane (`same_lane`); `network`, `concurrency`, `admin` cũng lấy /64 và hôm nay cùng lane a, chưa có trong `same_lane`; hai create cùng lúc nay đều thành công, nên nới nhóm này chỉ cần đo lịch tách lane trước. `contract` không đụng ví nên không bị khoá. Locator tìm hàng theo tên tenant bằng khớp chuỗi con (`hasText: 'beta-user'`) khớp cả hàng `beta-user-2`: tìm theo id, hoặc khớp có chặn đuôi `-<chữ>` như `tenantRowOf()` của `admin/admin-portal.spec.ts`.

## Giả định khi chạy trên env của release (prd, dữ liệu sống lâu)

- Mười hai thứ đổi trạng thái mà mọi tenant của env dùng chung — ADM-06 (giá toàn cục), FUNC-09 (control plane của env về 0, chỉ dev), FUNC-39 (CPU của máy cụm function bị một pod giữ, chỉ dev), ADM-15 (dừng `incus-worker` của cụm, cả `incus-worker-inventory` nơi có), `billing/seed-invoices.sql` (ghi thẳng vào DB), lệnh `L-x` ghi trên host Incus `singapore01`, các Job tạo từ CronJob `control-plane-job-backup-schedule` của BAK-20, BAK-22 (hai Job), BAK-28 và BAK-36 (mỗi Job chạy sớm lượt backup trong ngày của mọi tenant), FUNC-74 (một lần deploy hỏng giữ worker function hơn 10 phút, lệnh function của mọi tenant chờ), Job tạo từ CronJob `control-plane-job-function-code-cleanup` của FUNC-42 (chạy sớm lượt dọn code function của mọi tenant), FUNC-43 (worker function về 0: function của mọi tenant không được đếm trong lúc đó), FUNC-45 (CronJob meter của dev bị suspend: bucket VM, đĩa và snapshot của mọi tenant trong các phút đó mất) và FUNC-49 (worker function khởi động lại: một lần khởi động rơi đúng lúc tick làm thiếu một phút function của mọi tenant) — FUNC-09, FUNC-39 và bốn thứ cuối chỉ chạy trên dev (FUNC-09: control plane của prd về 0 làm API của mọi tenant không trả lời, N/A trên prd cho tới khi có env riêng cho nó; các thứ kia prd chưa có cụm function); các thứ còn lại chỉ chạy trên prd tới khách thật đầu tiên (`titan-ops status/known-state.md#first-real-customer`); từ đó chúng không chạy trên prd (N/A kèm lý do đó, hoặc một env riêng — Tôn Chủ chọn lúc đó). Kéo theo, tới khi spec tách hoặc tự bỏ qua: cả module `admin` (ADM-03 chung spec tuần tự với ADM-06 ở `admin/admin.spec.ts`; `run-module.sh` chạy cả thư mục, gồm ADM-08, ADM-09) và CC-03, CC-04 (CC-03 trả hoá đơn mà seed để lại; spec tuần tự nên CC-04 bị bỏ theo). Module khác chỉ đụng tenant test vẫn chạy.
- Trên prd chạy một lane (`titan-ops architecture/testing.md#regression-lanes`) (`run-module.sh` từng module theo thứ tự README); máy hai lane (`lanes.json`, `run-lanes.py`) giữ nguyên.
- `config.json` của portal prd không có `topUpEnabled` (prd không nhận thanh toán) ⇒ UI-07, UI-18 gọi `test.skip` kèm lý do `topUpEnabled` (report ghi N/A); UI-06 đo không có mục Receipts. `POST /v1/tenant/topups` không đọc `topUpEnabled` ⇒ ADM-08 vẫn tạo topup của nó qua API.
- Cap per-resource đọc từ hằng mặc định của `TenantQuota` (20 rule/network, 3 snapshot/VM, 3 snapshot/volume) vì không API nào đọc được. Cap volume (10) nay `GET /v1/tenant` trả ở `maxVolumes`, nhưng spec VOL-05 vẫn dùng hằng. Tenant test có cap khác ⇒ FW-04, VMS-03, VOL-05, VOL-10 đỏ có chủ ý — đọc cap bằng SQL (`L-x` của release) trước khi chạy.
- Mọi case có ghi quota trong bảng ở mục trên (NET-11, NET-13, NET-24, NET-28, FW-10, FW-11, FW-15, VM-15, VM-26, SSH-07, VMS-12, VOL-15, VOL-16, TEN-02, TEN-08, LB-15, CC-05…CC-12, ADM-13, BAK-39, CLI-29, CLI-36, CLI-42, `load-balancer`, `portal-ui`) đổi quota của tenant lane rồi trả lại ngay và trong `afterAll`, trừ: NET-11 để `maxNetworks` đã nâng qua NET-12, trả ở `finally` của NET-13 và trong `afterAll`; BAK-39 để `maxVms` và `maxVolumes` ở trần qua BAK-28 và BAK-29, trả ở `finally` của test thứ hai của nó và trong `afterAll`; CLI-29 để `maxNetworks` đã nâng qua CLI-30…CLI-33, trả ở CLI-34 và trong `afterAll`; CLI-36 để `maxVolumes` đã nâng qua CLI-37…CLI-39, trả ở CLI-40 và trong `afterAll`; ADM-13, `load-balancer` và `portal-ui` chỉ trong `afterAll`. Pod bị giết giữa chừng ⇒ quota lệch: SMOKE-04 log quota đầu mỗi lượt để so.
- FW-02, VMS-04, VMS-05 đọc trạng thái ngay sau request: cửa sổ là tới khi worker lease lệnh (poll 2 s) cộng thời gian provider làm — đỏ ở đây phải đối chiếu log trước khi ghi FINDING.
- CAT-05 đọc `/v1/os-images` trước khi CAT-06 sync, nên cần image đã có sẵn trên cluster.
- `billing/seed-invoices.sql` mỗi lượt để lại trên `admin-test` một hoá đơn `New` 900.000.000 ₫ (BIL-06) — quá hạn sau 6 ngày, cộng dồn vào công nợ của `admin-test` trong receivables. Trên prd nó là một `L-x`, chỉ tới khách thật đầu tiên.
- `admin` đổi giá một tier vài giây (ADM-06) mỗi lần chạy: trên prd cả module cần `L-x`, và chỉ chạy tới khách thật đầu tiên.
- `cli` đồng ý điều khoản thay `beta-user` nếu chưa đồng ý (`POST /v1/legal/acceptance` — bản ghi lâu dài).
- NET-05 chỉ đo khi tenant đã hết chỗ network (`test.skip` kèm lý do khi còn chỗ).
