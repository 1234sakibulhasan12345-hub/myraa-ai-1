package com.example.build

import com.example.ai.provider.BackendAiProxyClient
import com.example.ai.provider.ProviderHttpException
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
import java.net.URLEncoder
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
    val expiresAtEpochMs: Long = 0L
)

data class RemoteBuildJobResponse(
    val jobId: String,
    val projectId: String,
    val status: BuildJobStatus,
    val buildType: BuildType,
    val appName: String,
    val packageName: String,
    val versionName: String,
    val versionCode: Int,
    val logs: String,
    val errorSummary: String,
    val durationMs: Long,
    val artifact: RemoteBuildArtifact? = null,
    val createdAtEpochMs: Long = 0L
)

data class VerifiedApkDownload(
    val bytesWritten: Long,
    val sha256Hex: String
)

data class BuildCapabilitiesInfo(
    val apkBuildReady: Boolean,
    val androidSdkFound: Boolean,
    val gradleAvailable: Boolean,
    val javaAvailable: Boolean,
    val apksignerFound: Boolean,
    val sdkRoot: String,
    val advisoryMessage: String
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

    suspend fun getBuildCapabilities(baseUrl: String): Result<BuildCapabilitiesInfo> = withContext(Dispatchers.IO) {
        runCatching {
            val cleanBase = BackendAiProxyClient.requireValidUrl(baseUrl)
            val appCheckToken = appCheckTokenProvider()?.takeIf { it.isNotBlank() }

            try {
                val outcome = executeAuthenticated { bearer ->
                    Request.Builder()
                        .url("$cleanBase/v1/builds/capabilities")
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
                        throw parseBuildHttpError(resp.code, raw, "Failed to query build capabilities: HTTP ${resp.code}")
                    }
                    val json = JSONObject(raw)
                    BuildCapabilitiesInfo(
                        apkBuildReady = json.optBoolean("apkBuildReady", false),
                        androidSdkFound = json.optBoolean("androidSdkFound", false),
                        gradleAvailable = json.optBoolean("gradleAvailable", false),
                        javaAvailable = json.optBoolean("javaAvailable", false),
                        apksignerFound = json.optBoolean("apksignerFound", false),
                        sdkRoot = json.optString("sdkRoot", ""),
                        advisoryMessage = json.optString("advisoryMessage", "")
                    )
                }
            } catch (io: IOException) {
                throw ProviderHttpException(503, "OFFLINE", "Build server unreachable: ${io.localizedMessage}", io)
            }
        }
    }

    suspend fun submitBuild(
        baseUrl: String,
        projectId: String,
        buildType: BuildType,
        appName: String,
        packageName: String,
        versionName: String,
        versionCode: Int,
        files: List<ProjectFile>,
        runUnitTests: Boolean = false
    ): Result<RemoteBuildJobResponse> = withContext(Dispatchers.IO) {
        runCatching {
            val cleanBase = BackendAiProxyClient.requireValidUrl(baseUrl)
            require(files.isNotEmpty()) { "Project must contain at least one source file before building." }
            require(appName.isNotBlank()) { "App name is required for APK build." }
            require(packageName.isNotBlank()) { "Android package name is required for APK build." }

            val appCheckToken = appCheckTokenProvider()?.takeIf { it.isNotBlank() }
            val filesArray = JSONArray().apply {
                files.forEach { file ->
                    put(
                        JSONObject().apply {
                            put("path", file.path)
                            put("content", file.content)
                        }
                    )
                }
            }
            val payloadStr = JSONObject().apply {
                put("projectId", projectId)
                put("buildType", buildType.wireValue)
                put("appName", appName.trim())
                put("packageName", packageName.trim())
                put("versionName", versionName.ifBlank { "1.0.0" })
                put("versionCode", versionCode.coerceAtLeast(1))
                put("runUnitTests", runUnitTests)
                put("files", filesArray)
            }.toString()

            try {
                val outcome = executeAuthenticated { bearer ->
                    Request.Builder()
                        .url("$cleanBase/v1/builds")
                        .header("Authorization", "Bearer $bearer")
                        .apply {
                            if (appCheckToken != null) header("X-Firebase-AppCheck", appCheckToken)
                        }
                        .post(payloadStr.toRequestBody(jsonMediaType))
                        .build()
                }
                outcome.response.use { resp ->
                    val raw = resp.body?.string().orEmpty()
                    if (!resp.isSuccessful) {
                        throw parseBuildHttpError(resp.code, raw, "Build submission failed: HTTP ${resp.code}")
                    }
                    parseJobResponse(JSONObject(raw), cleanBase)
                }
            } catch (io: IOException) {
                throw ProviderHttpException(503, "OFFLINE", "Build server unreachable: ${io.localizedMessage}", io)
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
            require(cleanJobId.isNotBlank()) { "Build jobId cannot be blank." }
            val encodedJobId = URLEncoder.encode(cleanJobId, Charsets.UTF_8.name())
            val appCheckToken = appCheckTokenProvider()?.takeIf { it.isNotBlank() }

            try {
                val outcome = executeAuthenticated { bearer ->
                    Request.Builder()
                        .url("$cleanBase/v1/builds/$encodedJobId")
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
                        throw parseBuildHttpError(resp.code, raw, "Build status query failed: HTTP ${resp.code}")
                    }
                    parseJobResponse(JSONObject(raw), cleanBase)
                }
            } catch (io: IOException) {
                throw ProviderHttpException(503, "OFFLINE", "Build server unreachable while polling: ${io.localizedMessage}", io)
            }
        }
    }

    suspend fun downloadVerifiedApk(
        downloadUrl: String,
        expectedSha256: String,
        outputStream: OutputStream
    ): Result<VerifiedApkDownload> = withContext(Dispatchers.IO) {
        runCatching {
            val cleanDownloadUrl = BackendAiProxyClient.requireValidUrl(downloadUrl)
            val normalizedExpectedSha = expectedSha256.trim().lowercase(Locale.ROOT)
            require(normalizedExpectedSha.length == 64 && normalizedExpectedSha.all { it in '0'..'9' || it in 'a'..'f' }) {
                "Expected SHA-256 checksum must be a valid 64-character hex string."
            }
            val appCheckToken = appCheckTokenProvider()?.takeIf { it.isNotBlank() }

            try {
                val outcome = executeAuthenticated { bearer ->
                    Request.Builder()
                        .url(cleanDownloadUrl)
                        .header("Authorization", "Bearer $bearer")
                        .apply {
                            if (appCheckToken != null) header("X-Firebase-AppCheck", appCheckToken)
                        }
                        .get()
                        .build()
                }
                outcome.response.use { resp ->
                    if (!resp.isSuccessful) {
                        val rawErr = resp.body?.string().orEmpty()
                        throw parseBuildHttpError(resp.code, rawErr, "APK download failed: HTTP ${resp.code}")
                    }
                    val body = resp.body ?: throw IllegalStateException("APK download response body is empty.")

                    val digest = MessageDigest.getInstance("SHA-256")
                    val buffer = ByteArray(16 * 1024)
                    val headerMagic = ByteArray(4)
                    var headerRead = 0
                    var totalBytes = 0L

                    body.byteStream().use { input ->
                        while (true) {
                            val read = input.read(buffer)
                            if (read <= 0) break
                            if (headerRead < 4) {
                                val toCopy = minOf(4 - headerRead, read)
                                System.arraycopy(buffer, 0, headerMagic, headerRead, toCopy)
                                headerRead += toCopy
                            }
                            digest.update(buffer, 0, read)
                            outputStream.write(buffer, 0, read)
                            totalBytes += read
                        }
                    }
                    outputStream.flush()

                    if (totalBytes < 64L || headerRead < 4) {
                        throw IllegalStateException("Downloaded APK is empty or truncated ($totalBytes bytes).")
                    }
                    val hasZipMagic = headerMagic[0] == 0x50.toByte() &&
                        headerMagic[1] == 0x4B.toByte() &&
                        headerMagic[2] == 0x03.toByte() &&
                        headerMagic[3] == 0x04.toByte()
                    if (!hasZipMagic) {
                        throw IllegalStateException("Downloaded artifact failed APK/ZIP magic header verification.")
                    }

                    val actualSha256 = digest.digest().joinToString("") { byte ->
                        "%02x".format(Locale.ROOT, byte)
                    }
                    if (!actualSha256.equals(normalizedExpectedSha, ignoreCase = true)) {
                        throw SecurityException(
                            "APK SHA-256 verification failed: expected ${normalizedExpectedSha.take(16)}..., got ${actualSha256.take(16)}..."
                        )
                    }

                    VerifiedApkDownload(
                        bytesWritten = totalBytes,
                        sha256Hex = actualSha256
                    )
                }
            } catch (io: IOException) {
                throw ProviderHttpException(503, "OFFLINE", "APK download interrupted: ${io.localizedMessage}", io)
            }
        }
    }

    private suspend fun executeAuthenticated(requestFactory: suspend (bearerToken: String) -> Request) =
        FirebaseIdTokenProvider.executeWithBearerRetry(
            httpClient = httpClient,
            tokenFetcher = tokenFetcher,
            onMissingToken = {
                ProviderHttpException(
                    httpCode = 401,
                    errorCode = "FIREBASE_AUTH_REQUIRED",
                    message = "Google Sign-In Firebase ID Token is required to access the remote APK build server."
                )
            },
            requestFactory = requestFactory
        )

    private fun parseJobResponse(json: JSONObject, cleanBase: String): RemoteBuildJobResponse {
        val jobId = json.optString("jobId", "")
        require(jobId.isNotBlank()) { "Build server returned malformed job response without jobId." }

        val artifactObj = if (!json.isNull("artifact")) json.optJSONObject("artifact") else null
        val artifact = artifactObj?.let { art ->
            val rawPathOrUrl = art.optString("downloadUrl", "")
                .ifBlank { art.optString("downloadPath", "") }
                .trim()
            val resolvedUrl = when {
                rawPathOrUrl.startsWith("http://", ignoreCase = true) ||
                    rawPathOrUrl.startsWith("https://", ignoreCase = true) -> rawPathOrUrl
                rawPathOrUrl.startsWith("/") -> "$cleanBase$rawPathOrUrl"
                rawPathOrUrl.isNotBlank() -> "$cleanBase/$rawPathOrUrl"
                else -> "$cleanBase/v1/artifacts/$jobId/apk"
            }
            RemoteBuildArtifact(
                jobId = art.optString("jobId", jobId),
                fileName = art.optString("fileName", "app-debug.apk"),
                downloadUrl = resolvedUrl,
                sha256 = art.optString("sha256", ""),
                sizeBytes = art.optLong("sizeBytes", 0L),
                buildType = BuildType.fromWire(art.optString("buildType", json.optString("buildType", "DEBUG"))),
                apkVerified = art.optBoolean("apkVerified", false),
                signatureVerified = art.optBoolean("signatureVerified", false),
                expiresAtEpochMs = art.optLong("expiresAtEpochMs", 0L)
            )
        }

        return RemoteBuildJobResponse(
            jobId = jobId,
            projectId = json.optString("projectId", ""),
            status = BuildJobStatus.fromWire(json.optString("status", "QUEUED")),
            buildType = BuildType.fromWire(json.optString("buildType", "DEBUG")),
            appName = json.optString("appName", ""),
            packageName = json.optString("packageName", ""),
            versionName = json.optString("versionName", "1.0.0"),
            versionCode = json.optInt("versionCode", 1),
            logs = json.optString("logs", ""),
            errorSummary = json.optString("errorSummary", ""),
            durationMs = json.optLong("durationMs", 0L),
            artifact = artifact,
            createdAtEpochMs = json.optLong("createdAtEpochMs", 0L)
        )
    }

    private fun parseBuildHttpError(httpCode: Int, rawBody: String, fallbackMsg: String): ProviderHttpException {
        val json = runCatching { JSONObject(rawBody) }.getOrNull()
        val msg = json?.optString("error")?.takeIf { it.isNotBlank() } ?: fallbackMsg
        val rawCode = json?.optString("errorCode")?.takeIf { it.isNotBlank() }
        val resolvedCode = rawCode ?: when (httpCode) {
            401 -> if (msg.contains("App Check", ignoreCase = true)) "APP_CHECK_REQUIRED" else "FIREBASE_AUTH_REQUIRED"
            403 -> "FORBIDDEN"
            400, 404, 410, 422 -> "CONFIGURATION_ERROR"
            429 -> "RATE_LIMITED"
            502, 503, 504 -> "UNAVAILABLE"
            else -> "BUILD_SERVER_ERROR"
        }
        return ProviderHttpException(httpCode = httpCode, errorCode = resolvedCode, message = msg)
    }

    companion object {
        private fun defaultHttpClient(): OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(20, TimeUnit.SECONDS)
            .readTimeout(120, TimeUnit.SECONDS)
            .writeTimeout(60, TimeUnit.SECONDS)
            .build()
    }
}
