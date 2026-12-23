package io.gond.android

import java.io.ByteArrayOutputStream
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

class AndroidReleaseTest {
    private val current = JSONObject("""{"tag":"v0.3.37","files":{"android":{"name":"Gond-0.3.36.apk","size":3}}}""")
    private val manifest = JSONObject(
        """{"version":"0.3.36","versionCode":3036,"size":3,"sha256":"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"}""",
    )

    private fun check(installed: Long) = AndroidRelease.newerThan(installed) { url ->
        when (url) {
            "https://gond.io/download/current.json" -> current
            "https://gond.io/download/v0.3.37/android.json" -> manifest
            else -> error("Unexpected request to $url")
        }
    }

    @Test
    fun `a new server release only offers an upgrade to phones behind its APK`() {
        assertEquals("0.3.36", check(3024)?.version)
        assertNull(check(3036))
        assertNull(check(3037))
    }

    @Test
    fun `the update must match the advertised APK and stay under its release tag`() {
        manifest.put("size", 4)
        assertThrows(IllegalArgumentException::class.java) { check(3024) }
        manifest.put("size", 3)
        current.getJSONObject("files").getJSONObject("android").put("name", "../Gond-0.3.36.apk")
        assertThrows(IllegalArgumentException::class.java) { check(3024) }
        current.put("tag", "v0.3.37/../v0.3.36")
        assertThrows(IllegalArgumentException::class.java) { check(3024) }
    }

    @Test
    fun `a bad checksum or an oversized APK is rejected before download`() {
        val sha256 = manifest.getString("sha256")
        manifest.put("sha256", "z".repeat(64))
        assertThrows(IllegalArgumentException::class.java) { check(3024) }
        manifest.put("sha256", sha256)
        manifest.put("size", 200_000_000)
        current.getJSONObject("files").getJSONObject("android").put("size", 200_000_000)
        assertThrows(IllegalArgumentException::class.java) { check(3024) }
    }

    @Test
    fun `only complete downloads with the right checksum reach 100 percent`() {
        val release = requireNotNull(check(3024))
        val progress = mutableListOf<Int>()
        for (invalid in listOf("ab", "abcd", "abd")) {
            assertThrows(IllegalArgumentException::class.java) {
                release.copyVerified(invalid.byteInputStream(), ByteArrayOutputStream(), progress::add)
            }
        }
        assertFalse(100 in progress)
        val saved = ByteArrayOutputStream()
        release.copyVerified("abc".byteInputStream(), saved, progress::add)
        assertEquals("abc", saved.toString("UTF-8"))
        assertEquals(100, progress.last())
    }
}
