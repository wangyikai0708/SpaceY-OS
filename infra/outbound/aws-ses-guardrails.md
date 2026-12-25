# AWS SES 成本护栏（$5 Budgets 告警）、发信上限与安全防刷指引（T4 / EMAIL-5）

为防止邮箱账号被盗、脚本循环误触发或异常退信导致 AWS 账单飙升与发信信誉受损，上线 AWS SES 前必须配置以下四层护栏。

---

## 1. AWS Budgets 月度费用告警（$5 USD 阈值）

SpaceY-OS 个人/小团队日常通信按 AWS SES 单价 `$0.10 / 1,000 封` 估算，正常月支出通常 `< $0.50`。将预算阈值设为 **`$5.00/月`**（约 50,000 封），在 **实际消耗 80%（$4）、实际 100%（$5）及预测 100%（$5）** 三个节点自动发送告警邮件。

### 方式 A：AWS CLI 一键创建（推荐）

先复制并修改 `templates/aws-budget-5usd.json` 中的 `REPLACE_WITH_ALERT_EMAIL@example.com` 为你的**外部应急通知邮箱**（如 Gmail，避免自建邮箱故障时收不到告警），再执行：

```bash
AWS_ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
sed 's/REPLACE_WITH_ALERT_EMAIL@example.com/your-alert@gmail.com/g' \
  infra/outbound/templates/aws-budget-5usd.json > /tmp/spacey-budget.json

aws budgets create-budget \
  --account-id "${AWS_ACCOUNT_ID}" \
  --cli-input-json file:///tmp/spacey-budget.json

rm -f /tmp/spacey-budget.json
```

### 方式 B：AWS Console 手动创建

1. 进入 **AWS Billing and Cost Management → Budgets → Create budget**。
2. 选择 **Customize (advanced) → Cost budget**，名称填 `spacey-os-ses-monthly-5usd`。
3. Period 选 **Monthly**，Budgeted amount 选 **Fixed** 并填 **`5.00` USD**。
4. Scope 筛选 Service：**Amazon Simple Email Service**（建议额外建一个全账号 `$10` 总预算兜底）。
5. 添加三条告警阈值：Actual `80%`、Actual `100%`、Forecasted `100%`，接收人填外部应急邮箱。

---

## 2. SES 每日发信上限与 Stalwart 本地双层限流

| 保护层 | 位置 | 推荐初始阈值 | 作用 |
| :--- | :--- | :--- | :--- |
| **第一层：Stalwart 会话/队列限流** | 树莓派 `config.toml`（T2 已内置） | 单用户 `50/1h`、`200/1d`；单域名 `150/1h`、`1000/1d` | 账号被盗时第一时间在本机熔断，不消耗中继额度 |
| **第二层：AWS SES Account Sending Quota** | AWS SES 控制台（退出沙盒获批额度） | 初始申请 `5,000–10,000 封/24h`，每秒 `5–14 封` | 即使树莓派配置误改，云端仍有硬上限兜底 |
| **第三层：CloudWatch Bounce/Complaint 告警** | AWS CloudWatch（绑定 Configuration Set） | 硬退信率 `> 4%`（红线 `5%`）、投诉率 `> 0.08%`（红线 `0.1%`） | 防止触发 AWS SES 自动暂停发信审查 |

> **关键说明**：AWS SES 退出沙盒后默认会给出较高的每日配额（常见 `50,000 封/24h`）。请务必在树莓派 `infra/stalwart/.env` 中保持较低的 `RATE_LIMIT_USER_DAILY`（默认 `200`）与 `RATE_LIMIT_DOMAIN_DAILY`（默认 `1000`），并配合 CloudWatch 对 `Send` 指标设置 24 小时超阈值（如 `> 1,000 封`）告警，形成真正的硬成本闸门。

---

## 3. Configuration Set 日常与营销通道隔离

在 AWS SES 控制台（**Configuration sets → Create configuration set**）提前创建两个配置集：

1. **`spacey-daily`（阶段一立即启用）**：
   - Sending：启用 TLS（**Require TLS**，防止明文降级）。
   - Suppression list：勾选 **Account-level suppression list**（自动屏蔽已硬退信/投诉地址，避免重复投递扣信誉）。
   - Event destination：绑定 Amazon SNS Topic（订阅 **Bounces** 与 **Complaints**），推送至管理员告警邮箱或后续 BFF Webhook。
   - **Identity 默认绑定**：在 `skotor.com`（及后续所有日常主域名）的 Verified Identity 页面，将 **Default configuration set** 直接设为 `spacey-daily`。
2. **`spacey-marketing`（预留给阶段三 Listmonk）**：
   - 仅绑定营销子域（如 `news.skotor.com`），独立统计打开/退信/投诉指标，即使营销活动退信偏高也绝不拖累 `spacey-daily` 的主域声誉。

---

## 4. IAM SMTP 凭据最小权限策略

不要使用 AWS Root 账号或管理员 Access Key 生成 SMTP 凭据。创建专用 IAM 用户（如 `spacey-ses-daily-smtp`），仅附加最小权限策略：

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowSpaceyDailySesSendOnly",
      "Effect": "Allow",
      "Action": [
        "ses:SendEmail",
        "ses:SendRawEmail"
      ],
      "Resource": "*",
      "Condition": {
        "StringEquals": {
          "ses:FromAddress": [
            "roki@skotor.com",
            "yikai@skotor.com"
          ]
        }
      }
    }
  ]
}
```

> 若未来接入多个动态新增的自主域名，可将 Condition 改为按域名 Identity ARN 限制（`"Resource": "arn:aws:ses:<region>:<account-id>:identity/*"` 并限制 `ses:ConfigurationSetName = "spacey-daily"`），兼顾安全与多域名自助建号灵活性。
