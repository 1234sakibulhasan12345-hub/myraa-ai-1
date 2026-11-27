package com.example.build

import com.example.core.security.FirebaseIdTokenFetcher
import com.example.core.security.FirebaseIdTokenProvider
import com.example.core.security.getAppCheckTokenBestEffort
import com.example.data.model.BuildJobStatus
import com.example.data.model.BuildType
import com.example.data.model.ProjectFile
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.OutputStream
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

data class RemoteBuildArtifactResponse(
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
    val artifact: RemoteBuildArtifactResponse?
)

data class VerifiedApkDownloadResult(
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

    companion object {
        private val JSON_MEDIA = "application/json; charset=utf-8".toMediaType()

        fun defaultHttpClient(): OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(20, TimeUnit.SECONDS)
            .readTimeout(60, TimeUnit.SECONDS)
            .writeTimeout(60, TimeUnit.SECONDS)
            .build()
    }

    private fun normalizeBaseUrl(rawUrl: String): String {
        val clean = rawUrl.trim().trimEnd('/')
        require(clean.isNotBlank()) { "Remote Build Server URL is blank." }
        return clean
    }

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
        try {
            val cleanBase = normalizeBaseUrl(baseUrl)
            val filesJson = JSONArray()
            files.forEach { file ->
                filesJson.put(
                    JSONObject().apply {
                        put("path", file.path)
                        put("content", file.content)
                    }
                )
            }
            val payload = JSONObject().apply {
                put("projectId", projectId)
                put("buildType", buildType.wireValue)
                put("appName", appName)
                put("packageName", packageName)
                put("versionName", versionName)
                put("versionCode", versionCode)
                put("files", filesJson)
            }.toString()

            val outcome = FirebaseIdTokenProvider.executeWithBearerRetry(
                httpClient = httpClient,
                tokenFetcher = tokenFetcher,
                onMissingToken = { IllegalStateException("Firebase sign-in required for remote Gradle build.") }
            ) { bearer ->
                val appCheck = appCheckTokenProvider()?.trim()
                Request.Builder()
                    .url("$cleanBase/v1/builds")
                    .post(payload.toRequestBody(JSON_MEDIA))
                    .header("Authorization", "Bearer $bearer")
                    .apply {
                        if (!appCheck.isNullOrBlank()) {
                            header("X-Firebase-AppCheck", appCheck)
                        }
                    }
                    .build()
            }

            outcome.response.use { resp ->
                val raw = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) {
                    val errMsg = runCatching { JSONObject(raw).optString("error") }.getOrNull()
                        ?.takeIf { it.isNotBlank() }
                        ?: "Build submission failed (HTTP ${resp.code})."
                    return@withContext Result.failure(IllegalStateException(errMsg))
                }
                Result.success(parseBuildJob(cleanBase, JSONObject(raw)))
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            Result.failure(e)
        }
    }

    suspend fun getBuildStatus(
        baseUrl: String,
        jobId: String
    ): Result<RemoteBuildJobResponse> = withContext(Dispatchers.IO) {
        try {
            val cleanBase = normalizeBaseUrl(baseUrl)
            val outcome = FirebaseIdTokenProvider.executeWithBearerRetry(
                httpClient = httpClient,
                tokenFetcher = tokenFetcher,
                onMissingToken = { IllegalStateException("Firebase sign-in required to check build status.") }
            ) { bearer ->
                val appCheck = appCheckTokenProvider()?.trim()
                Request.Builder()
                    .url("$cleanBase/v1/builds/$jobId")
                    .get()
                    .header("Authorization", "Bearer $bearer")
                    .apply {
                        if (!appCheck.isNullOrBlank()) {
                            header("X-Firebase-AppCheck", appCheck)
                        }
                    }
                    .build()
            }

            outcome.response.use { resp ->
                val raw = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) {
                    val errMsg = runCatching { JSONObject(raw).optString("error") }.getOrNull()
                        ?.takeIf { it.isNotBlank() }
                        ?: "Build status request failed (HTTP ${resp.code})."
                    return@withContext Result.failure(IllegalStateException(errMsg))
                }
                Result.success(parseBuildJob(cleanBase, JSONObject(raw)))
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            Result.failure(e)
        }
    }

    suspend fun downloadVerifiedApk(
        downloadUrl: String,
        expectedSha256: String,
        outputStream: OutputStream
    ): Result<VerifiedApkDownloadResult> = withContext(Dispatchers.IO) {
        try {
            val cleanUrl = downloadUrl.trim()
            require(cleanUrl.startsWith("https://") || cleanUrl.startsWith("http://")) {
                "Verified APK downloadUrl must be a full HTTP/HTTPS URL."
            }
            val cleanExpectedSha = expectedSha256.trim().lowercase()
            require(cleanExpectedSha.length == 64) {
                "Expected SHA-256 digest must be 64 hex characters."
            }

            val outcome = FirebaseIdTokenProvider.executeWithBearerRetry(
                httpClient = httpClient,
                tokenFetcher = tokenFetcher,
                onMissingToken = { IllegalStateException("Firebase sign-in required to download APK artifact.") }
            ) { bearer ->
                val appCheck = appCheckTokenProvider()?.trim()
                Request.Builder()
                    .url(cleanUrl)
                    .get()
                    .header("Authorization", "Bearer $bearer")
                    .apply {
                        if (!appCheck.isNullOrBlank()) {
                            header("X-Firebase-AppCheck", appCheck)
                        }
                    }
                    .build()
            }

            outcome.response.use { resp ->
                if (!resp.isSuccessful) {
                    val raw = resp.body?.string().orEmpty()
                    val errMsg = runCatching { JSONObject(raw).optString("error") }.getOrNull()
                        ?.takeIf { it.isNotBlank() }
                        ?: "APK artifact download failed (HTTP ${resp.code})."
                    return@withContext Result.failure(IllegalStateException(errMsg))
                }
                val body = resp.body ?: return@withContext Result.failure(
                    IllegalStateException("APK download response body is empty.")
                )
                val digest = MessageDigest.getInstance("SHA-256")
                val buffer = ByteArray(16 * 1024)
                var totalBytes = 0L
                val magicHeader = ByteArray(4)
                var headerRead = 0

                body.byteStream().use { input ->
                    while (true) {
                        val read = input.read(buffer)
                        if (read <= 0) break
                        if (headerRead < 4) {
                            val toCopy = minOf(4 - headerRead, read)
                            System.arraycopy(buffer, 0, magicHeader, headerRead, toCopy)
                            headerRead += toCopy
                        }
                        digest.update(buffer, 0, read)
                        outputStream.write(buffer, 0, read)
                        totalBytes += read
                    }
                }
                outputStream.flush()

                if (headerRead < 4 ||
                    magicHeader[0] != 0x50.toByte() ||
                    magicHeader[1] != 0x4B.toByte() ||
                    magicHeader[2] != 0x03.toByte() ||
                    magicHeader[3] != 0x04.toByte()
                ) {
                    return@withContext Result.failure(
                        IllegalStateException("Downloaded artifact failed APK ZIP magic header verification.")
                    )
                }

                val actualSha = digest.digest().joinToString("") { "%02x".format(it) }
                if (!actualSha.equals(cleanExpectedSha, ignoreCase = true)) {
                    return@withContext Result.failure(
                        IllegalStateException("APK SHA-256 verification failed: expected $cleanExpectedSha, got $actualSha.")
                    )
                }

                Result.success(VerifiedApkDownloadResult(bytesWritten = totalBytes, sha256Hex = actualSha))
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            Result.failure(e)
        }
    }

    private fun parseBuildJob(cleanBaseUrl: String, json: JSONObject): RemoteBuildJobResponse {
        val artJson = json.optJSONObject("artifact")
        val artifact = artJson?.let { a ->
            val rawPathOrUrl = a.optString("downloadUrl").ifBlank { a.optString("downloadPath") }
            val resolvedUrl = when {
                rawPathOrUrl.startsWith("http://") || rawPathOrUrl.startsWith("https://") -> rawPathOrUrl
                rawPathOrUrl.startsWith("/") -> "$cleanBaseUrl$rawPathOrUrl"
                rawPathOrUrl.isNotBlank() -> "$cleanBaseUrl/$rawPathOrUrl"
                else -> ""
            }
            RemoteBuildArtifactResponse(
                jobId = a.optString("jobId"),
                fileName = a.optString("fileName"),
                downloadUrl = resolvedUrl,
                sha256 = a.optString("sha256"),
                sizeBytes = a.optLong("sizeBytes"),
                buildType = BuildType.fromWire(a.optString("buildType", "DEBUG")),
                apkVerified = a.optBoolean("apkVerified", false),
                signatureVerified = a.optBoolean("signatureVerified", false),
                expiresAtEpochMs = a.optLong("expiresAtEpochMs")
            )
        }
        return RemoteBuildJobResponse(
            jobId = json.optString("jobId"),
            projectId = json.optString("projectId"),
            status = BuildJobStatus.fromWire(json.optString("status", "QUEUED")),
            buildType = BuildType.fromWire(json.optString("buildType", "DEBUG")),
            appName = json.optString("appName"),
            packageName = json.optString("packageName"),
            versionName = json.optString("versionName", "1.0.0"),
            versionCode = json.optInt("versionCode", 1),
            logs = json.optString("logs"),
            errorSummary = json.optString("errorSummary"),
            durationMs = json.optLong("durationMs", 0L),
            artifact = artifact
        )
    }
}
