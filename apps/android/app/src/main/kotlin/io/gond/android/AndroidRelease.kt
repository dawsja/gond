package io.gond.android

import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import org.json.JSONObject

private const val DOWNLOADS = "https://gond.io/download"
private const val MAX_METADATA = 32 * 1024
private const val MAX_APK = 100L * 1024 * 1024

private fun <T> fetch(url: String, read: (InputStream) -> T): T {
    val connection = URL(url).openConnection() as HttpURLConnection
    try {
        connection.instanceFollowRedirects = false
        connection.connectTimeout = 10_000
        connection.readTimeout = 20_000
        connection.useCaches = false
        check(connection.responseCode == HttpURLConnection.HTTP_OK)
        return connection.inputStream.use(read)
    } finally {
        connection.disconnect()
    }
}

private fun metadata(url: String) = fetch(url) { input ->
    val bytes = ByteArray(MAX_METADATA + 1)
    var length = 0
    while (true) {
        val count = input.read(bytes, length, bytes.size - length)
        if (count < 0) break
        length += count
        require(length <= MAX_METADATA)
    }
    JSONObject(String(bytes, 0, length, Charsets.UTF_8))
}

internal class AndroidRelease private constructor(
    val version: String,
    val code: Long,
    val size: Long,
    private val sha256: String,
    private val url: String,
) {
    fun download(output: OutputStream, progress: (Int) -> Unit) {
        fetch(url) { copyVerified(it, output, progress) }
    }

    fun copyVerified(input: InputStream, output: OutputStream, progress: (Int) -> Unit) {
        val digest = MessageDigest.getInstance("SHA-256")
        val buffer = ByteArray(32 * 1024)
        var total = 0L
        var percent = 0
        while (true) {
            val count = input.read(buffer)
            if (count < 0) break
            total += count
            require(total <= size)
            digest.update(buffer, 0, count)
            output.write(buffer, 0, count)
            val next = (total * 100 / size).toInt()
            if (next > percent && next < 100) {
                percent = next
                progress(percent)
            }
        }
        require(total == size && digest.digest().joinToString("") { "%02x".format(it) } == sha256)
        progress(100)
    }

    companion object {
        private val versionPattern = Regex("""[0-9]+\.[0-9]+\.[0-9]+""")

        fun newerThan(installed: Long, read: (String) -> JSONObject = ::metadata): AndroidRelease? {
            val current = read("$DOWNLOADS/current.json")
            val tag = current.getString("tag")
            require(tag.startsWith("v") && versionPattern.matches(tag.drop(1)))
            val apk = current.getJSONObject("files").getJSONObject("android")
            val manifest = read("$DOWNLOADS/$tag/android.json")
            val version = manifest.getString("version")
            val name = apk.getString("name")
            val code = manifest.getLong("versionCode")
            val size = manifest.getLong("size")
            val sha256 = manifest.getString("sha256")
            require(versionPattern.matches(version) && name == "Gond-$version.apk")
            require(code in 1..Int.MAX_VALUE.toLong())
            require(size in 1..MAX_APK && size == apk.getLong("size"))
            require(sha256.matches(Regex("[0-9a-f]{64}")))
            if (code <= installed) return null
            return AndroidRelease(version, code, size, sha256, "$DOWNLOADS/$tag/$name")
        }
    }
}
