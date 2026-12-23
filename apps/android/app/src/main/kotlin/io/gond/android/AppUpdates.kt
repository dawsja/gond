package io.gond.android

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.os.Build
import android.os.SystemClock
import androidx.core.content.IntentCompat
import androidx.core.content.pm.PackageInfoCompat
import java.io.File
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject

internal object AppUpdates {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var nextCheck = 0L
    private var sessionId: Int? = null

    data class State(
        val phase: String = "idle",
        val release: AndroidRelease? = null,
        val percent: Int = 0,
        val confirmation: Intent? = null,
    ) {
        val busy get() = phase in setOf("checking", "permission", "downloading", "installing")

        fun json(): String = JSONObject()
            .put("phase", phase)
            .put("version", release?.version)
            .put("size", release?.size)
            .put("percent", percent)
            .toString()
    }

    val state = MutableStateFlow(State())

    fun check(automatic: Boolean = false) {
        if (BuildConfig.DEBUG || state.value.busy) return
        val now = SystemClock.elapsedRealtime()
        if (automatic && now < nextCheck) return
        nextCheck = now + 6 * 60 * 60 * 1000L
        state.value = State("checking")
        scope.launch {
            state.value = try {
                val release = withContext(Dispatchers.IO) { AndroidRelease.newerThan(BuildConfig.VERSION_CODE.toLong()) }
                if (release == null) State("current") else State("available", release)
            } catch (_: Exception) {
                nextCheck = SystemClock.elapsedRealtime() + 60_000L
                State("checkFailed")
            }
        }
    }

    fun install(activity: MainActivity) {
        val current = state.value
        val release = current.release ?: return
        if (current.busy) return
        if (activity.packageManager.canRequestPackageInstalls()) {
            download(activity.applicationContext, release)
        } else {
            state.value = State("permission", release)
            try {
                activity.askForInstallPermission()
            } catch (_: Exception) {
                state.value = State("denied", release)
            }
        }
    }

    fun permissionResult(context: Context) {
        val current = state.value
        val release = current.release ?: return
        if (current.phase != "permission") return
        if (context.packageManager.canRequestPackageInstalls()) download(context.applicationContext, release)
        else state.value = State("denied", release)
    }

    private fun download(context: Context, release: AndroidRelease) {
        state.value = State("downloading", release)
        scope.launch {
            val installer = context.packageManager.packageInstaller
            try {
                val id = withContext(Dispatchers.IO) {
                    val file = File(context.cacheDir, "update.apk")
                    try {
                        file.outputStream().use { output ->
                            release.download(output) { state.value = State("downloading", release, it) }
                        }
                        verifyPackage(context, file, release)
                        stage(installer, file)
                    } finally {
                        file.delete()
                    }
                }
                sessionId = id
                state.value = State("installing", release)
                val intent = Intent(context, UpdateReceiver::class.java)
                val mutable = if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0
                val result = PendingIntent.getBroadcast(context, id, intent, PendingIntent.FLAG_UPDATE_CURRENT or mutable)
                withContext(Dispatchers.IO) {
                    installer.openSession(id).use { it.commit(result.intentSender) }
                }
            } catch (_: Exception) {
                if (sessionId == null) state.value = State("downloadFailed", release)
                else failInstall(context)
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun verifyPackage(context: Context, file: File, release: AndroidRelease) {
        val pm = context.packageManager
        val flags = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES else PackageManager.GET_SIGNATURES
        fun signers(info: PackageInfo) = if (Build.VERSION.SDK_INT >= 28) info.signingInfo?.apkContentsSigners else info.signatures
        val apk = requireNotNull(pm.getPackageArchiveInfo(file.path, flags))
        val installed = pm.getPackageInfo(context.packageName, flags)
        require(apk.packageName == context.packageName && apk.versionName == release.version)
        require(PackageInfoCompat.getLongVersionCode(apk) == release.code && release.code > PackageInfoCompat.getLongVersionCode(installed))
        val trusted = requireNotNull(signers(installed))
        require(trusted.isNotEmpty() && trusted.toSet() == signers(apk)?.toSet())
    }

    private fun stage(installer: PackageInstaller, file: File): Int {
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
            setAppPackageName(BuildConfig.APPLICATION_ID)
            setSize(file.length())
            if (Build.VERSION.SDK_INT >= 31) setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_REQUIRED)
        }
        val id = installer.createSession(params)
        try {
            installer.openSession(id).use { session ->
                session.openWrite("base.apk", 0, file.length()).use { output ->
                    file.inputStream().use { it.copyTo(output) }
                    session.fsync(output)
                }
            }
            return id
        } catch (failure: Exception) {
            installer.abandonSession(id)
            throw failure
        }
    }

    fun result(context: Context, intent: Intent) {
        if (intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1) != sessionId) return
        when (intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                val prompt = IntentCompat.getParcelableExtra(intent, Intent.EXTRA_INTENT, Intent::class.java)
                if (prompt == null) failInstall(context) else state.value = state.value.copy(confirmation = prompt)
            }
            PackageInstaller.STATUS_SUCCESS -> {
                sessionId = null
                state.value = State("current")
            }
            else -> {
                sessionId = null
                state.value = State("installFailed", state.value.release)
            }
        }
    }

    fun confirm(activity: MainActivity) {
        val prompt = state.value.confirmation ?: return
        state.value = state.value.copy(confirmation = null)
        try {
            activity.startActivity(prompt)
        } catch (_: Exception) {
            failInstall(activity)
        }
    }

    private fun failInstall(context: Context) {
        sessionId?.let { runCatching { context.packageManager.packageInstaller.abandonSession(it) } }
        sessionId = null
        state.value = State("installFailed", state.value.release)
    }
}

class UpdateReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) = AppUpdates.result(context, intent)
}
