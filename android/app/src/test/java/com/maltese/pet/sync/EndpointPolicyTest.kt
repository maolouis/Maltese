package com.maltese.pet.sync

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class EndpointPolicyTest {

    private fun normalize(raw: String, debug: Boolean = false) =
        EndpointPolicy.normalizeBaseUrl(raw, allowCleartextLoopback = debug)

    @Test
    fun https_isAcceptedAndNormalized() {
        assertEquals(EndpointCheck.Valid("https://sync.example.com"), normalize("  https://sync.example.com/  "))
        assertEquals(
            EndpointCheck.Valid("https://sync.example.com:8443/api"),
            normalize("https://sync.example.com:8443/api/"),
        )
        assertEquals(EndpointCheck.Valid("https://sync.example.com"), normalize("HTTPS://Sync.Example.com"))
    }

    @Test
    fun http_publicHost_isAlwaysRejected() {
        assertTrue(normalize("http://sync.example.com", debug = true) is EndpointCheck.Invalid)
        assertTrue(normalize("http://sync.example.com", debug = false) is EndpointCheck.Invalid)
        assertTrue(normalize("http://192.168.1.20:8787", debug = true) is EndpointCheck.Invalid)
    }

    @Test
    fun http_loopback_isAllowedOnlyInDebug() {
        assertEquals(EndpointCheck.Valid("http://10.0.2.2:8787"), normalize("http://10.0.2.2:8787/", debug = true))
        assertEquals(EndpointCheck.Valid("http://127.0.0.1:8787"), normalize("http://127.0.0.1:8787", debug = true))
        assertEquals(EndpointCheck.Valid("http://localhost:8787"), normalize("http://localhost:8787", debug = true))

        assertTrue(normalize("http://10.0.2.2:8787", debug = false) is EndpointCheck.Invalid)
        assertTrue(normalize("http://127.0.0.1:8787", debug = false) is EndpointCheck.Invalid)
        assertTrue(normalize("http://localhost:8787", debug = false) is EndpointCheck.Invalid)
    }

    @Test
    fun rejectsUserInfoQueryFragmentAndBadFormats() {
        assertTrue(normalize("https://user:pass@sync.example.com") is EndpointCheck.Invalid)
        assertTrue(normalize("https://sync.example.com/base?x=1") is EndpointCheck.Invalid)
        assertTrue(normalize("https://sync.example.com/#frag") is EndpointCheck.Invalid)
        assertTrue(normalize("") is EndpointCheck.Invalid)
        assertTrue(normalize("   ") is EndpointCheck.Invalid)
        assertTrue(normalize("sync.example.com") is EndpointCheck.Invalid)
        assertTrue(normalize("ftp://sync.example.com") is EndpointCheck.Invalid)
        assertTrue(normalize("ws://sync.example.com") is EndpointCheck.Invalid)
    }

    @Test
    fun isLoopback_matchesDebugAllowList() {
        assertTrue(EndpointPolicy.isLoopback("127.0.0.1"))
        assertTrue(EndpointPolicy.isLoopback("LOCALHOST"))
        assertTrue(EndpointPolicy.isLoopback("10.0.2.2"))
        assertTrue(!EndpointPolicy.isLoopback("sync.example.com"))
    }
}