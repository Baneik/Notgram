use super::TelegramRuntime;
use serde::Deserialize;
use serde_json::Value;

const MAX_PERFORMANCE_LOG_BATCH: usize = 50;
const MAX_VISIBLE_PERFORMANCE_LOG_RECORDS: usize = 240;

const ALLOWED_PERFORMANCE_EVENTS: &[&str] = &[
    "ui_memory_usage",
    "ui_history_data",
    "ui_history_cache_confirmation",
    "ui_history_merge",
    "ui_history_render",
    "ui_conversation_switch",
    "ui_conversation_viewport",
    "ui_conversation_trace",
    "ui_conversation_row",
    "ui_conversation_member",
    "ui_frame_drop",
    "ui_layout_shift",
    "ui_long_frame",
    "ui_long_task",
    "ui_message_projection",
    "ui_photo_preview",
    "ui_performance_log_drop",
    "ui_react_commit",
    "ui_slow_interaction",
    "ui_startup",
    "ui_tdlib_update_batch",
    "ui_visual_jitter",
    "media_first_frame",
    "media_seek_completed",
    "media_frame_quality",
    "media_playback_started",
    "media_buffering_started",
    "media_buffering_recovered",
    "media_playback_error",
    "media_playback_recovery",
    "video_window_descriptor_received",
    "video_window_initialized",
    "video_window_open_failed",
    "video_window_open_started",
];
const ALLOWED_PERFORMANCE_DETAIL_FIELDS: &[&str] = &[
    "cacheBytes",
    "activeCacheBytes",
    "cacheEntryCount",
    "heapBytes",
    "pendingCount",
    "background",
    "addedCount",
    "afterCount",
    "averageFrameGapMs",
    "anchorShiftPx",
    "asyncWaitDurationMs",
    "asyncWaitCount",
    "asyncWaitFailed",
    "asyncWaitInFlight",
    "attributionCount",
    "baseDurationMs",
    "batchCount",
    "bufferedAheadMs",
    "beforeCount",
    "blockCount",
    "blockingDurationMs",
    "bottleneckDurationMs",
    "bottleneckStage",
    "cached",
    "cancelled",
    "causeDomain",
    "causeKind",
    "chatCount",
    "chatHash",
    "completedStageMask",
    "componentKind",
    "containerKind",
    "dataDurationMs",
    "domContentLoadedMs",
    "domCompleteMs",
    "domInteractiveMs",
    "durationMs",
    "queueDurationMs",
    "totalDurationMs",
    "sourceWidth",
    "sourceHeight",
    "imageWidth",
    "imageHeight",
    "byteCount",
    "imageToken",
    "phase",
    "duringConversationSwitch",
    "duringHistoryLoad",
    "droppedCount",
    "droppedFrames",
    "totalFrames",
    "evidenceKind",
    "expectedFrames",
    "failed",
    "firstContentfulPaintMs",
    "firstPaintMs",
    "forcedStyleLayoutDurationMs",
    "forumCount",
    "frameBudgetMs",
    "frameGapMs",
    "pageCount",
    "purpose",
    "stopReason",
    "remainingBoundaryCount",
    "frontendWorkDurationMs",
    "fullscreen",
    "hasMore",
    "inputDelayMs",
    "interactionKind",
    "jitterMs",
    "jitterScore",
    "loadEventMs",
    "loadedCount",
    "unreadCountBucket",
    "anchorMessagePresent",
    "localCacheHit",
    "remainingCachedCount",
    "continuationPages",
    "longestMainThreadStallMs",
    "longestScriptDurationMs",
    "mainThreadBlocked",
    "mainThreadBlockedDurationMs",
    "mainThreadStallCount",
    "maxShiftScore",
    "maxFrameGapMs",
    "mediaDurationKnown",
    "mediaErrorCode",
    "mediaKind",
    "mediaNetworkState",
    "mediaReadyState",
    "mediaAttempt",
    "mediaFailureStage",
    "mediaRangeStatus",
    "mediaRecoveryId",
    "mediaRecoveryState",
    "messageUpdateCount",
    "chatUpdateCount",
    "fileUpdateCount",
    "otherUpdateCount",
    "pendingUpdateCount",
    "oldestUpdateAgeMs",
    "deliveryDurationMs",
    "messageCount",
    "missedFrames",
    "missingStageMask",
    "movedDistancePx",
    "navigationKind",
    "networkOnline",
    "observedAtMs",
    "pageVisible",
    "pauseDurationMs",
    "phaseKind",
    "presentationDelayMs",
    "positionDurationMs",
    "processingDurationMs",
    "projectionDurationMs",
    "reactDurationMs",
    "refreshRateHz",
    "refreshRateSource",
    "regionKind",
    "responseStartMs",
    "renderDurationMs",
    "restoreDurationMs",
    "scriptDurationMs",
    "scriptCount",
    "scriptInvokerKind",
    "scriptSourceKind",
    "scrollHeight",
    "scrollTop",
    "clientHeight",
    "viewportHeight",
    "bottomDistancePx",
    "viewportClipPx",
    "footerPresent",
    "footerGapPx",
    "footerHeight",
    "latestGapPx",
    "measuredRowErrorPx",
    "mountedRowCount",
    "ancestorScrollTop",
    "cssZoom",
    "deviceScale",
    "followLatest",
    "scrollMode",
    "bottomReconcileActive",
    "pointerActive",
    "middleAutoScroll",
    "latestRowPresent",
    "shiftScore",
    "shiftCount",
    "sourceCount",
    "sourceCharPosition",
    "sampleCount",
    "startTimeMs",
    "styleLayoutDurationMs",
    "streaming",
    "targetKind",
    "timedOut",
    "traceId",
    "traceWaitDurationMs",
    "transitionDurationMs",
    "presentationDurationMs",
    "reactProfiled",
    "unstableFrameCount",
    "uiStall",
    "viewTransition",
    "virtualListDurationMs",
    "visualResponseDurationMs",
    "titleUpdateDurationMs",
    "messagesVisibleDurationMs",
    "firstScreenMediaDurationMs",
    "firstScreenMediaFailed",
    "windowId",
    "windowFocused",
    "windowKind",
    "impactedAreaPx",
    "selectionDurationMs",
    "traceSession",
    "traceSeq",
    "traceTimeMs",
    "traceOriginMs",
    "traceRun",
    "traceKind",
    "triggerKind",
    "finishKind",
    "recordCount",
    "traceElapsedMs",
    "writerKind",
    "beforeTop",
    "requestedTop",
    "actualTop",
    "targetIndex",
    "alignKind",
    "smooth",
    "messageToken",
    "replyToken",
    "revisionToken",
    "contentKind",
    "mediaKind",
    "hasReply",
    "hasKeyboard",
    "hasAlbum",
    "isRemoving",
    "isLocallyDeleted",
    "textLength",
    "mediaWidth",
    "mediaHeight",
    "live",
    "isBot",
    "remote",
    "permanent",
    "fromCache",
    "immediate",
    "archiveEnabled",
    "deadlineLagMs",
    "snapshotId",
    "rowToken",
    "blockIndex",
    "itemIndex",
    "partitionToken",
    "firstMessageToken",
    "lastMessageToken",
    "knownHeight",
    "rowHeight",
    "rowTop",
    "rowWidth",
    "rowOffsetTop",
    "rowLayoutHeight",
    "transformY",
    "scaleY",
    "removingCount",
    "mappingMismatch",
    "firstItemIndex",
    "selectedRowCount",
    "expectedIndex",
    "memberCount",
    "minimumTop",
    "maximumTop",
    "minimumHeight",
    "maximumHeight",
    "minimumDistance",
    "maximumDistance",
    "reversalCount",
    "trusted",
    "inputKind",
    "direction",
    "button",
    "keyKind",
    "generation",
    "removalActive",
    "removedCount",
    "anchorActive",
    "anchorToken",
    "anchorOffset",
    "reconcileMode",
    "verificationPassCount",
    "userIntentActive",
    "smoothActive",
    "structuralChange",
    "reducedMotion",
    "resizeDelta",
    "measuredSize",
    "heightMeasurement",
];

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PerformanceLogRecord {
    event: String,
    details: Value,
}

fn performance_thresholds(event: &str) -> (f64, f64) {
    match event {
        "ui_startup" => (1_000.0, 2_500.0),
        "ui_history_data" => (500.0, 1_500.0),
        "ui_history_cache_confirmation" => (500.0, 1_500.0),
        "ui_history_merge" => (16.0, 50.0),
        "ui_conversation_switch" => (100.0, 250.0),
        "ui_message_projection" => (8.0, 16.0),
        "ui_photo_preview" => (250.0, 1_000.0),
        "ui_visual_jitter" => (6.0, 12.0),
        "ui_react_commit" | "ui_tdlib_update_batch" => (16.0, 50.0),
        "ui_performance_log_drop" => (0.0, 1.0),
        "video_window_descriptor_received"
        | "video_window_initialized"
        | "video_window_open_started" => (250.0, 1_000.0),
        "video_window_open_failed" => (0.0, 1.0),
        "media_playback_started" | "media_first_frame" | "media_seek_completed" => (500.0, 1_500.0),
        "media_buffering_started" | "media_buffering_recovered" => (250.0, 1_000.0),
        "media_playback_error" => (0.0, 0.0),
        _ => (50.0, 100.0),
    }
}

pub(crate) fn validate_performance_record(
    event: &str,
    details: &Value,
) -> Result<&'static str, String> {
    if !ALLOWED_PERFORMANCE_EVENTS.contains(&event) {
        return Err("不支持的性能日志事件".to_string());
    }
    let Value::Object(fields) = details else {
        return Err("性能日志详情必须是对象".to_string());
    };
    if fields.len() > 48
        || fields
            .keys()
            .any(|key| !ALLOWED_PERFORMANCE_DETAIL_FIELDS.contains(&key.as_str()))
        || fields
            .values()
            .any(|value| !matches!(value, Value::Number(_) | Value::Bool(_) | Value::Null))
    {
        return Err("性能日志详情格式无效".to_string());
    }

    if event == "ui_conversation_switch"
        && fields.get("causeDomain").and_then(Value::as_f64) == Some(4.0)
    {
        if fields.get("cancelled").and_then(Value::as_bool) == Some(true) {
            return Ok("info");
        }
        if fields.get("timedOut").and_then(Value::as_bool) == Some(true) {
            return Ok("warn");
        }
    }
    if event == "ui_frame_drop" {
        return Ok(match fields.get("missedFrames").and_then(Value::as_f64) {
            Some(value) if value >= 6.0 => "error",
            Some(value) if value >= 2.0 => "warn",
            _ => "info",
        });
    }

    let measurement = if event == "ui_layout_shift" {
        fields.get("shiftScore").and_then(Value::as_f64)
    } else {
        fields.get("durationMs").and_then(Value::as_f64)
    };
    let (warning, critical) = if event == "ui_layout_shift" {
        (0.02, 0.1)
    } else {
        performance_thresholds(event)
    };
    Ok(match measurement {
        Some(value) if value >= critical => "error",
        Some(value) if value >= warning => "warn",
        _ => "info",
    })
}

impl TelegramRuntime {
    pub(super) fn log_performance_batch(
        &self,
        records: Vec<PerformanceLogRecord>,
    ) -> Result<(), String> {
        if records.is_empty() || records.len() > MAX_PERFORMANCE_LOG_BATCH {
            return Err("性能日志批次大小无效".to_string());
        }
        let records = records
            .into_iter()
            .map(|record| {
                let level = validate_performance_record(&record.event, &record.details)?;
                Ok((level.to_string(), record.event, record.details))
            })
            .collect::<Result<Vec<_>, String>>()?;
        if let Some(logger) = self.logger() {
            logger.write_performance_batch(records);
        }
        Ok(())
    }

    pub(super) fn log_performance(&self, event: &str, details: Value) -> Result<(), String> {
        self.log_performance_batch(vec![PerformanceLogRecord {
            event: event.to_string(),
            details,
        }])
    }

    pub(super) fn read_performance_records(&self) -> Vec<Value> {
        self.logger()
            .map(|logger| logger.read_performance_records(MAX_VISIBLE_PERFORMANCE_LOG_RECORDS))
            .unwrap_or_default()
    }

    pub(super) fn clear_performance_records(&self) -> Result<(), String> {
        if let Some(logger) = self.logger() {
            logger.clear_performance_records()?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn performance_logs_accept_only_bounded_numeric_diagnostics() {
        let runtime = TelegramRuntime::new();
        assert!(
            runtime
                .log_performance(
                    "ui_history_render",
                    json!({ "durationMs": 12.5, "addedCount": 30, "failed": false }),
                )
                .is_ok()
        );
        assert!(
            runtime
                .log_performance(
                    "ui_conversation_switch",
                    json!({
                        "durationMs": 132.0,
                        "traceId": 4,
                        "cached": true,
                        "reactDurationMs": 28.0,
                        "bottleneckStage": 4,
                        "bottleneckDurationMs": 28.0,
                        "windowKind": 1,
                    }),
                )
                .is_ok()
        );
        assert!(
            runtime
                .log_performance(
                    "media_playback_error",
                    json!({
                        "durationMs": 0,
                        "mediaKind": 1,
                        "streaming": true,
                        "mediaErrorCode": 4,
                        "mediaReadyState": 0,
                        "mediaNetworkState": 3,
                        "mediaDurationKnown": false,
                    }),
                )
                .is_ok()
        );
        assert!(
            runtime
                .log_performance("arbitrary_event", json!({ "durationMs": 1 }))
                .is_err()
        );
        assert!(
            runtime
                .log_performance("ui_history_render", json!({ "text": "message content" }))
                .is_err()
        );
        assert!(
            runtime
                .log_performance("ui_history_render", json!({ "chatId": 991 }))
                .is_err()
        );
        assert!(
            runtime
                .log_performance(
                    "ui_visual_jitter",
                    json!({
                        "durationMs": 8.0,
                        "jitterMs": 8.0,
                        "jitterScore": 0.48,
                        "unstableFrameCount": 8,
                        "sampleCount": 24,
                    }),
                )
                .is_ok()
        );
        assert!(
            runtime
                .log_performance(
                    "media_playback_started",
                    json!({ "durationMs": 720.0, "mediaKind": 1, "streaming": true }),
                )
                .is_ok()
        );
        assert_eq!(
            validate_performance_record(
                "ui_slow_interaction",
                &json!({ "startTimeMs": 50_000, "durationMs": 40 }),
            ),
            Ok("info")
        );
        assert_eq!(
            validate_performance_record(
                "ui_slow_interaction",
                &json!({ "startTimeMs": 50_000, "durationMs": 72 }),
            ),
            Ok("warn")
        );
        assert_eq!(
            validate_performance_record(
                "ui_slow_interaction",
                &json!({ "startTimeMs": 50_000, "durationMs": 120 }),
            ),
            Ok("error")
        );
        assert_eq!(
            validate_performance_record("ui_layout_shift", &json!({ "shiftScore": 0.1 })),
            Ok("error")
        );
        assert_eq!(
            validate_performance_record(
                "ui_frame_drop",
                &json!({ "durationMs": 25, "missedFrames": 2, "refreshRateHz": 120 }),
            ),
            Ok("warn")
        );
        assert_eq!(
            validate_performance_record(
                "ui_visual_jitter",
                &json!({ "durationMs": 8, "jitterScore": 0.48, "sampleCount": 24 }),
            ),
            Ok("warn")
        );
        assert_eq!(
            validate_performance_record(
                "ui_conversation_switch",
                &json!({
                    "durationMs": 8_000,
                    "timedOut": true,
                    "uiStall": false,
                    "causeDomain": 4,
                    "missingStageMask": 32,
                }),
            ),
            Ok("warn")
        );
        assert_eq!(
            validate_performance_record(
                "ui_conversation_switch",
                &json!({
                    "durationMs": 8_000,
                    "timedOut": true,
                    "uiStall": false,
                    "causeDomain": 3,
                    "asyncWaitInFlight": true,
                }),
            ),
            Ok("error")
        );
        assert_eq!(
            validate_performance_record(
                "ui_conversation_switch",
                &json!({
                    "durationMs": 500,
                    "cancelled": true,
                    "uiStall": false,
                    "causeDomain": 4,
                }),
            ),
            Ok("info")
        );
    }

    #[test]
    fn updated_switch_and_photo_timings_accept_only_numeric_evidence() {
        assert!(
            super::validate_performance_record(
                "ui_conversation_switch",
                &json!({ "durationMs": 600, "presentationDurationMs": 180, "reactProfiled": false })
            )
            .is_ok()
        );
        assert!(
            super::validate_performance_record(
                "ui_photo_preview",
                &json!({ "durationMs": 80, "queueDurationMs": 120, "totalDurationMs": 200 })
            )
            .is_ok()
        );
        assert!(
            super::validate_performance_record(
                "ui_conversation_switch",
                &json!({ "presentationDurationMs": "message content" })
            )
            .is_err()
        );
    }

    #[test]
    fn viewport_diagnostics_preserve_signed_geometry_without_message_data() {
        let geometry = json!({
            "scrollTop": 1200.5, "scrollHeight": 1901, "clientHeight": 700,
            "viewportHeight": 700.25, "bottomDistancePx": 0.5, "viewportClipPx": 18,
            "footerPresent": true, "footerGapPx": -18.5, "footerHeight": 12,
            "latestGapPx": -6.5, "measuredRowErrorPx": 0.25, "mountedRowCount": 20,
            "ancestorScrollTop": 0, "cssZoom": 1, "deviceScale": 1.25,
            "followLatest": true, "scrollMode": 0, "bottomReconcileActive": false,
            "pointerActive": false, "middleAutoScroll": false, "latestRowPresent": true
        });
        assert!(super::validate_performance_record("ui_conversation_viewport", &geometry).is_ok());
        assert!(
            super::validate_performance_record("ui_conversation_viewport", &json!({ "chatId": 1 }))
                .is_err()
        );
        assert!(
            super::validate_performance_record(
                "ui_conversation_viewport",
                &json!({ "latestGapPx": "message" })
            )
            .is_err()
        );
    }

    #[test]
    fn conversation_trace_accepts_correlated_numeric_evidence_only() {
        for (event, details) in [
            (
                "ui_conversation_trace",
                json!({
                    "traceSession": 3, "traceRun": 1, "traceSeq": 9,
                    "traceTimeMs": 123.5, "traceOriginMs": 1789095840000_u64,
                    "traceKind": 4, "writerKind": 1, "beforeTop": 20,
                    "requestedTop": 200, "actualTop": 100, "generation": 2
                }),
            ),
            (
                "ui_conversation_row",
                json!({
                    "traceSession": 3, "rowToken": 8, "partitionToken": 5,
                    "knownHeight": 10, "rowHeight": 526.1, "rowTop": -123.5,
                    "blockIndex": 5, "itemIndex": 1000005, "firstItemIndex": 1000000,
                    "mappingMismatch": true, "transformY": -20, "scaleY": 1
                }),
            ),
            (
                "ui_conversation_member",
                json!({
                    "traceSession": 3, "messageToken": 4, "rowToken": 8,
                    "contentKind": 1, "hasReply": true, "hasKeyboard": false,
                    "isRemoving": true, "expectedIndex": 5
                }),
            ),
        ] {
            assert!(super::validate_performance_record(event, &details).is_ok());
            assert!(
                super::validate_performance_record(event, &json!({ "messageId": 123 })).is_err()
            );
            assert!(
                super::validate_performance_record(event, &json!({ "messageToken": "raw-id" }))
                    .is_err()
            );
            assert!(
                super::validate_performance_record(event, &json!({ "rowToken": [1, 2] })).is_err()
            );
        }
    }
}
