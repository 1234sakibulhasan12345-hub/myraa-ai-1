package com.example.build

import com.example.ai.provider.BackendAiProxyClient
import com.example.core.security.FirebaseIdTokenFetcher
import com.example.core.security.FirebaseIdTokenProvider
import com.example.core.security.getAppCheckTokenBestEffort
import com.example.data.model.BuildJobStatus
import com.example.data.model.BuildType
import com.example.data.model.ProjectFile
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.io.OutputStream
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.TimeUnit

data class RemoteBuildArtifact(
    val jobId: String,
    val fileName: String,
    val downloadUrl: String,
    val sha256: String,
    val sizeBytes: Long,
    val buildType: BuildType,
    val apkVerified: Boolean,
    val signatureVerified: Boolean = false,
    val expiresAtEpochMs: Long
)

data class RemoteBuildJobResponse(
    val jobId: String,
    val status: BuildJobStatus,
    val logs: String = "",
    val errorSummary: String = "",
    val durationMs: Long = 0L,
    val artifact: RemoteBuildArtifact? = null
)

data class VerifiedApkDownload(
    val bytesWritten: Long,
    val sha256Hex: String
)

class BuildServerClient(
    private val httpClient: OkHttpClient = defaultHttpClient(),
    private val tokenFetcher: FirebaseIdTokenFetcher = FirebaseIdTokenProvider.defaultFetcher(),
    private val appCheckTokenProvider: suspend () -> String? = {
        getAppCheckTokenBestEffort(forceRefresh = false)
    }
) {
    constructor(
        httpClient: OkHttpClient = defaultHttpClient(),
        tokenProvider: suspend () -> String?,
        appCheckTokenProvider: suspend () -> String? = {
            getAppCheckTokenBestEffort(forceRefresh = false)
        }
    ) : this(
        httpClient = httpClient,
        tokenFetcher = FirebaseIdTokenFetcher { _ -> tokenProvider() },
        appCheckTokenProvider = appCheckTokenProvider
    )

    private val jsonMediaType = "application/json; charset=utf-8".toMediaType()

    suspend fun submitBuild(
        baseUrl: String,
        projectId: String,
        buildType: BuildType,
        appName: String,
        packageName: String,
        versionName: String,
        versionCode: Int,
        files: List<ProjectFile>
    ): Result<RemoteBuildJobResponse> = withContext(Dispatchers.IO) {
        runCatching {
            val cleanBase = BackendAiProxyClient.requireValidUrl(baseUrl)
            val appCheckToken = appCheckTokenProvider()?.takeIf { it.isNotBlank() }
            val filesArray = JSONArray().apply {
                files.forEach { file ->
                    put(
                        JSONObject()
                            .put("path", file.path)
                            .put("content", file.content)
                    )
                }
            }
            val payload = JSONObject()
                .put("projectId", projectId)
                .put("buildType", buildType.wireValue)
                .put("appName", appName)
                .put("packageName", packageName)
                .put("versionName", versionName)
                .put("versionCode", versionCode)
                .put("files", filesArray)
                .toString()

            try {
                val outcome = executeAuthenticated { bearer ->
                    Request.Builder()
                        .url("$cleanBase/v1/builds")
                        .header("Authorization", "Bearer $bearer")
                        .apply {
                            if (appCheckToken != null) header("X-Firebase-AppCheck", appCheckToken)
                        }
                        .post(payload.toRequestBody(jsonMediaType))
                        .build()
                }
                outcome.response.use { resp ->
                    val raw = resp.body?.string().orEmpty()
                    if (!resp.isSuccessful) {
                        throw IllegalStateException(extractErrorMessage(raw, "Build dispatch failed: HTTP ${resp.code}"))
                    }
                    parseJobResponse(JSONObject(raw), cleanBase)
                }
            } catch (io: IOException) {
                throw IllegalStateException("Build server unreachable: ${io.localizedMessage ?: "network error"}", io)
            }
        }
    }

    suspend fun getBuildStatus(
        baseUrl: String,
        jobId: String
    ): Result<RemoteBuildJobResponse> = withContext(Dispatchers.IO) {
        runCatching {
            val cleanBase = BackendAiProxyClient.requireValidUrl(baseUrl)
            val cleanJobId = jobId.trim()
            require(cleanJobId.isNotEmpty()) { "Build jobId cannot be empty." }
            val appCheckToken = appCheckTokenProvider()?.takeIf { it.isNotBlank() }

            try {
                val outcome = executeAuthenticated { bearer ->
                    Request.Builder()
                        .url("$cleanBase/v1/builds/$cleanJobId")
                        .header("Authorization", "Bearer $bearer")
                        .apply {
                            if (appCheckToken != null) header("X-Firebase-AppCheck", appCheckToken)
                        }
                        .get()
                        .build()
                }
                outcome.response.use { resp ->
                    val raw = resp.body?.string().orEmpty()
                    if (!resp.isSuccessful) {
                        throw IllegalStateException(extractErrorMessage(raw, "Failed to query build status: HTTP ${resp.code}"))
                    }
                    parseJobResponse(JSONObject(raw), cleanBase)
                }
            } catch (io: IOException) {
                throw IllegalStateException("Build server unreachable: ${io.localizedMessage ?: "network error"}", io)
            }
        }
    }

    suspend fun downloadVerifiedApk(
        downloadUrl: String,
        expectedSha256: String,
        outputStream: OutputStream
    ): Result<VerifiedApkDownload> = withContext(Dispatchers.IO) {
        runCatching {
            val cleanUrl = BackendAiProxyClient.requireValidUrl(downloadUrl)
            val normalizedExpected = expectedSha256.trim().lowercase(Locale.ROOT)
            require(normalizedExpected.length == 64) { "Invalid expected SHA-256 digest for APK verification." }
            val appCheckToken = appCheckTokenProvider()?.takeIf { it.isNotBlank() }

            try {
                val outcome = executeAuthenticated { bearer ->
                    Request.Builder()
                        .url(cleanUrl)
                        .header("Authorization", "Bearer $bearer")
                        .apply {
                            if (appCheckToken != null) header("X-Firebase-AppCheck", appCheckToken)
                        }
                        .get()
                        .build()
                }
                outcome.response.use { resp ->
                    if (!resp.isSuccessful) {
                        val errRaw = resp.body?.string().orEmpty()
                        throw IllegalStateException(extractErrorMessage(errRaw, "APK download failed: HTTP ${resp.code}"))
                    }
                    val body = resp.body ?: throw IllegalStateException("Empty APK response body.")
                    val digest = MessageDigest.getInstance("SHA-256")
                    val buffer = ByteArray(16 * 1024)
                    val header = ByteArray(4)
                    var headerRead = 0
                    var totalBytes = 0L

                    body.byteStream().use { input ->
                        while (true) {
                            val read = input.read(buffer)
                            if (read < 0) break
                            if (read == 0) continue

                            if (headerRead < 4) {
                                val toCopy = minOf(4 - headerRead, read)
                                System.arraycopy(buffer, 0, header, headerRead, toCopy)
                                headerRead += toCopy
                            }
                            digest.update(buffer, 0, read)
                            outputStream.write(buffer, 0, read)
                            totalBytes += read
                        }
                    }
                    outputStream.flush()

                    check(totalBytes > 4L) { "Downloaded APK file is empty or truncated." }
                    val isZipMagic = headerRead == 4 &&
                        header[0] == 0x50.toByte() &&
                        header[1] == 0x4B.toByte() &&
                        header[2] == 0x03.toByte() &&
                        header[3] == 0x04.toByte()
                    check(isZipMagic) { "Downloaded binary failed ZIP/APK magic header verification." }

                    val actualSha256 = digest.digest().joinToString("") { "%02x".format(it) }
                    check(actualSha256 == normalizedExpected) {
                        "APK SHA-256 verification failed: expected $normalizedExpected but got $actualSha256."
                    }

                    VerifiedApkDownload(
                        bytesWritten = totalBytes,
                        sha256Hex = actualSha256
                    )
                }
            } catch (io: IOException) {
                throw IllegalStateException("APK download failed: ${io.localizedMessage ?: "network error"}", io)
            }
        }
    }

    private suspend fun executeAuthenticated(requestFactory: suspend (bearerToken: String) -> Request) =
        FirebaseIdTokenProvider.executeWithBearerRetry(
            httpClient = httpClient,
            tokenFetcher = tokenFetcher,
            onMissingToken = {
                IllegalStateException("Google Sign-In Firebase ID token is required to access remote build server.")
            },
            requestFactory = requestFactory
        )

    private fun parseJobResponse(json: JSONObject, cleanBaseUrl: String): RemoteBuildJobResponse {
        val jobId = json.optString("jobId", "")
        val status = BuildJobStatus.fromWire(json.optString("status", "QUEUED"))
        val logs = json.optString("logs", "")
        val errorSummary = json.optString("errorSummary", "")
        val durationMs = json.optLong("durationMs", 0L)

        val artObj = json.optJSONObject("artifact")
        val artifact = artObj?.let { art ->
            val rawUrl = art.optString("downloadUrl", "").trim()
            val rawPath = art.optString("downloadPath", "").trim()
            val resolvedUrl = when {
                rawUrl.startsWith("https://", ignoreCase = true) || rawUrl.startsWith("http://", ignoreCase = true) -> rawUrl
                rawUrl.startsWith("/") -> "$cleanBaseUrl$rawUrl"
                rawPath.startsWith("https://", ignoreCase = true) || rawPath.startsWith("http://", ignoreCase = true) -> rawPath
                rawPath.startsWith("/") -> "$cleanBaseUrl$rawPath"
                rawPath.isNotEmpty() -> "$cleanBaseUrl/$rawPath"
                else -> "$cleanBaseUrl/v1/artifacts/${art.optString("jobId", jobId)}/apk"
            }
            RemoteBuildArtifact(
                jobId = art.optString("jobId", jobId),
                fileName = art.optString("fileName", "app-debug.apk"),
                downloadUrl = resolvedUrl,
                sha256 = art.optString("sha256", ""),
                sizeBytes = art.optLong("sizeBytes", 0L),
                buildType = BuildType.fromWire(art.optString("buildType", "DEBUG")),
                apkVerified = art.optBoolean("apkVerified", false),
                signatureVerified = art.optBoolean("signatureVerified", false),
                expiresAtEpochMs = art.optLong("expiresAtEpochMs", 0L)
            )
        }

        return RemoteBuildJobResponse(
            jobId = jobId,
            status = status,
            logs = logs,
            errorSummary = errorSummary,
            durationMs = durationMs,
            artifact = artifact
        )
    }

    private fun extractErrorMessage(rawBody: String, fallback: String): String {
        val json = runCatching { JSONObject(rawBody) }.getOrNull()
        return json?.optString("error")?.takeIf { it.isNotBlank() } ?: fallback
    }

    companion object {
        private fun defaultHttpClient(): OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(90, TimeUnit.SECONDS)
            .writeTimeout(60, TimeUnit.SECONDS)
            .build()
    }
}
