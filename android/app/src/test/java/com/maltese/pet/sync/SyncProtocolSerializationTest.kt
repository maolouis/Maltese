package com.maltese.pet.sync

import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class SyncProtocolSerializationTest {

    @Test
    fun snapshotResponse_parsesSnakeCaseAndIgnoresUnknownFields() {
        val json = """
            {
              "server_time_ms": 1766400000000,
              "todo_seq": 42,
              "todo_has_more": true,
              "unknown_future_field": "ignored",
              "todos": [
                {"id":"t-1","title":"写周报","completed":false,"created_at":1000,"completed_at":null,
                 "started_at":null,"active_since":null,"elapsed_ms":0,"updated_at_ms":1500,
                 "deleted":false,"server_seq":41,"updated_by_device_id":"dev-a","extra":1}
              ],
              "mobile_manifest": {"seq":3,"updated_at_ms":1700,
                "entries":[{"id":"todo","name":"待办","kind":"builtin","route":"todo"}]}
            }
        """.trimIndent()
        val resp = SyncJson.decodeFromString(SnapshotResponse.serializer(), json)
        assertEquals(1766400000000L, resp.serverTimeMs)
        assertEquals(42L, resp.todoSeq)
        assertTrue(resp.todoHasMore)
        assertEquals(1, resp.todos.size)
        val todo = resp.todos[0]
        assertEquals("t-1", todo.id)
        assertEquals("写周报", todo.title)
        assertEquals(1500L, todo.updatedAtMs)
        assertEquals(41L, todo.serverSeq)
        assertEquals("dev-a", todo.updatedByDeviceId)
        assertEquals(3L, resp.mobileManifest.seq)
        assertEquals("todo", resp.mobileManifest.entries[0].route)
    }

    @Test
    fun pushRequest_usesSnakeCaseKeys() {
        val item = TodoItem(id = "android-1", title = "买牛奶", createdAt = 1000L, updatedAtMs = 2000L)
        val payload = SyncJson.encodeToString(
            PushRequest.serializer(),
            PushRequest(listOf(PushOp(opId = "op-1", item = item))),
        )
        assertTrue(payload.contains("\"op_id\":\"op-1\""))
        assertTrue(payload.contains("\"created_at\":1000"))
        assertTrue(payload.contains("\"updated_at_ms\":2000"))
        assertTrue(payload.contains("\"elapsed_ms\":0"))
        assertTrue(payload.contains("\"deleted\":false"))
    }

    @Test
    fun pushResponse_parsesStaleCanonicalItem() {
        val json = """{"server_time_ms":2000,"todo_seq":7,"results":[{"op_id":"op-1","status":"stale","item":{"id":"android-1","title":"服务端版本","completed":true,"created_at":1,"updated_at_ms":1999,"server_seq":7}}]}"""
        val resp = SyncJson.decodeFromString(PushResponse.serializer(), json)
        assertEquals(1, resp.results.size)
        assertEquals("stale", resp.results[0].status)
        assertEquals("服务端版本", resp.results[0].item?.title)
        assertEquals(7L, resp.results[0].item?.serverSeq)
    }

    @Test
    fun errorEnvelope_parsesRateLimitFields() {
        val json = """{"error":{"code":"rate_limited","message":"too many","retry_after":30,"request_id":"req-9"}}"""
        val env = SyncJson.decodeFromString(ErrorEnvelope.serializer(), json)
        assertEquals("rate_limited", env.error.code)
        assertEquals(30, env.error.retryAfter)
        assertEquals("req-9", env.error.requestId)
    }

    @Test
    fun loginRequest_usesSnakeCaseAccountId() {
        val json = SyncJson.encodeToString(
            AuthLoginRequest.serializer(),
            AuthLoginRequest("00000000-0000-0000-0000-000000000001", "Android · Pixel", "secret"),
        )
        assertTrue(json.contains("\"account_id\":\"00000000-0000-0000-0000-000000000001\""))
        assertTrue(json.contains("\"device_name\":\"Android · Pixel\""))
    }

    @Test
    fun pullResponse_parsesCursorFields() {
        val json = """{"server_time_ms":5,"items":[{"id":"a","title":"x","deleted":true,"updated_at_ms":9,"server_seq":12}],"next_seq":12,"has_more":false,"reset_required":true}"""
        val resp = SyncJson.decodeFromString(TodoPullResponse.serializer(), json)
        assertEquals(12L, resp.nextSeq)
        assertTrue(resp.resetRequired)
        assertTrue(resp.items[0].deleted)
    }
}