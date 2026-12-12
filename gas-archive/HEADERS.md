# Header Semua Tab — Spreadsheet "Content Plan - Database" (LIVE)

- **Spreadsheet ID:** 1kL4_gmq2sLXWX6JaTPMfKHJdqgUoOqa3EFCIlWzgfE8
- **Dibaca:** 11 Des 2026, via Google Sheets API (bukan browser, bukan repo)
- **Metode hitung baris data:** jumlah sel non-kosong di kolom A dikurangi 1 (baris header). Ini perkiraan — baris yang kolom A-nya kosong tapi kolom lain terisi tidak terhitung.
- **Total tab:** 23 (22 bernama + Sheet1 yang KOSONG — 0 header, 0 baris data)

## Temuan kunci

- **Sheet1 KOSONG TOTAL** — tab default tanpa header dan tanpa data. Aman diabaikan saat migrasi (tidak perlu tabel Supabase).
- **CONTENTS = 40 kolom.** 13 kolom di luar repo (27 kolom): `youtube_privacy`, `made_for_kids`, `platform_post_id`, `publish_error`, `publish_attempts`, `next_retry_at`, `large_upload`, `upload_session_uri`, `uploaded_bytes`, `worker_claimed_at`, `worker_last_seen`, `worker_run_id`, `youtube_conn_id`. Lima yang sebelumnya tidak diketahui namanya: `youtube_privacy`, `made_for_kids`, `worker_claimed_at`, `worker_last_seen`, `worker_run_id`.
- **CONTENT_METRICS = 14 kolom.** 5 kolom di luar repo (9 kolom): `metric_id`, `saves`, `updated_at`, `instagram_media_id`, `published_at`. (Tebakan recon sebelumnya — `reach`/`impressions` — SALAH; tidak ada kolom itu.)
- **Tab yang hampir kosong (hanya header):** AI_CONVERSATIONS, AI_MESSAGES, PROJECT_TASKS, PROJECT_COMMENTS, SETTINGS, CONTENT_METRICS, ACCOUNT_METRICS, CAMPAIGNS, IMPORT_LOG, NOTIFICATIONS — 0 baris data. Data nyata hanya ada di: CONTENTS (39), ACTIVITY_LOG (3065), MEDIA_LIBRARY (16), OAUTH_CONNECTIONS (12), SESSIONS (8), BRAND_CONTEXT (7), SCHEDULE_SLOTS (10), UNIFIED_INBOX (2), ACCOUNTS (2), USERS (1), AI_QUOTA (1), FEED_LAYOUT (1).

## Sheet1

- Header: 0 kolom | Perkiraan baris data: 0

(tidak ada header — tab kosong)

## AI_CONVERSATIONS

- Header: 6 kolom | Perkiraan baris data: 0

1. `conversation_id`
2. `username`
3. `brand_name`
4. `title`
5. `created_at`
6. `updated_at`

## AI_MESSAGES

- Header: 7 kolom | Perkiraan baris data: 0

1. `message_id`
2. `conversation_id`
3. `role`
4. `content`
5. `tool`
6. `tool_data`
7. `created_at`

## AI_QUOTA

- Header: 4 kolom | Perkiraan baris data: 1

1. `username`
2. `window_start`
3. `request_count`
4. `updated_at`

## PROJECT_TASKS

- Header: 13 kolom | Perkiraan baris data: 0

1. `task_id`
2. `brand_name`
3. `title`
4. `description`
5. `image_url`
6. `assignee`
7. `status`
8. `approval_status`
9. `due_date`
10. `linked_content_ids`
11. `created_by`
12. `created_at`
13. `updated_at`

## PROJECT_COMMENTS

- Header: 6 kolom | Perkiraan baris data: 0

1. `comment_id`
2. `task_id`
3. `author`
4. `comment_text`
5. `comment_type`
6. `created_at`

## FEED_LAYOUT

- Header: 5 kolom | Perkiraan baris data: 1

1. `layout_id`
2. `brand_name`
3. `platform`
4. `ordered_ids`
5. `updated_at`

## USERS

- Header: 8 kolom | Perkiraan baris data: 1

1. `user_id`
2. `username`
3. `password_hash`
4. `salt`
5. `role`
6. `is_active`
7. `created_at`
8. `updated_at`

## SESSIONS

- Header: 5 kolom | Perkiraan baris data: 8

1. `session_id`
2. `user_id`
3. `username`
4. `expires_at`
5. `created_at`

## SETTINGS

- Header: 4 kolom | Perkiraan baris data: 0

1. `setting_key`
2. `setting_value`
3. `description`
4. `updated_at`

## ACCOUNTS

- Header: 14 kolom | Perkiraan baris data: 2

1. `account_id`
2. `brand_name`
3. `platform`
4. `account_name`
5. `username`
6. `profile_url`
7. `niche`
8. `account_type`
9. `target_followers`
10. `current_followers`
11. `account_status`
12. `notes`
13. `created_at`
14. `updated_at`

## CONTENTS

- Header: 40 kolom | Perkiraan baris data: 0

1. `content_id`
2. `brand_name`
3. `account_id`
4. `platform`
5. `campaign_id`
6. `content_title`
7. `content_description`
8. `content_pillar`
9. `content_type`
10. `content_format`
11. `content_category`
12. `caption`
13. `hashtag`
14. `script`
15. `content_reference`
16. `production_date`
17. `scheduled_date`
18. `scheduled_time`
19. `published_date`
20. `content_status`
21. `priority`
22. `responsible_person`
23. `video_url`
24. `thumbnail_url`
25. `notes`
26. `created_at`
27. `updated_at`
28. `youtube_privacy`
29. `made_for_kids`
30. `platform_post_id`
31. `publish_error`
32. `publish_attempts`
33. `next_retry_at`
34. `large_upload`
35. `upload_session_uri`
36. `uploaded_bytes`
37. `worker_claimed_at`
38. `worker_last_seen`
39. `worker_run_id`
40. `youtube_conn_id`

## CONTENT_METRICS

- Header: 14 kolom | Perkiraan baris data: 0

1. `metric_id`
2. `content_id`
3. `views`
4. `likes`
5. `comments`
6. `shares`
7. `saves`
8. `updated_at`
9. `brand_name`
10. `platform`
11. `engagement_rate`
12. `recorded_at`
13. `instagram_media_id`
14. `published_at`

## ACCOUNT_METRICS

- Header: 5 kolom | Perkiraan baris data: 0

1. `metric_id`
2. `account_id`
3. `date`
4. `followers`
5. `total_views`

## CAMPAIGNS

- Header: 5 kolom | Perkiraan baris data: 0

1. `campaign_id`
2. `name`
3. `start_date`
4. `end_date`
5. `status`

## MEDIA_LIBRARY

- Header: 6 kolom | Perkiraan baris data: 16

1. `media_id`
2. `brand_name`
3. `file_name`
4. `file_url`
5. `type`
6. `uploaded_at`

## IMPORT_LOG

- Header: 4 kolom | Perkiraan baris data: 0

1. `log_id`
2. `date`
3. `status`
4. `rows_processed`

## ACTIVITY_LOG

- Header: 5 kolom | Perkiraan baris data: 3065

1. `activity_id`
2. `timestamp`
3. `action`
4. `module`
5. `details`

## NOTIFICATIONS

- Header: 4 kolom | Perkiraan baris data: 0

1. `notif_id`
2. `date`
3. `message`
4. `is_read`

## SCHEDULE_SLOTS

- Header: 11 kolom | Perkiraan baris data: 10

1. `slot_id`
2. `brand_name`
3. `time_slot`
4. `mon`
5. `tue`
6. `wed`
7. `thu`
8. `fri`
9. `sat`
10. `sun`
11. `is_active`

## BRAND_CONTEXT

- Header: 13 kolom | Perkiraan baris data: 7

1. `brand_id`
2. `brand_name`
3. `niche`
4. `target_audience`
5. `tone_of_voice`
6. `product_or_core_hook`
7. `updated_at`
8. `mood`
9. `guidelines`
10. `narrative_style`
11. `hook_formulas`
12. `learned_patterns`
13. `pillar_learning`

## OAUTH_CONNECTIONS

- Header: 10 kolom | Perkiraan baris data: 12

1. `conn_id`
2. `brand_name`
3. `platform`
4. `platform_user_id`
5. `username`
6. `access_token`
7. `refresh_token`
8. `expires_at`
9. `status`
10. `connected_at`

## UNIFIED_INBOX

- Header: 20 kolom | Perkiraan baris data: 2

1. `msg_id`
2. `brand_name`
3. `platform`
4. `post_id`
5. `post_title`
6. `sender_username`
7. `comment_text`
8. `reply_text`
9. `status`
10. `received_at`
11. `replied_at`
12. `msg_type`
13. `parent_id`
14. `is_read`
15. `like_count`
16. `reply_count`
17. `is_hidden`
18. `is_deleted`
19. `reported`
20. `platform_reply_id`
