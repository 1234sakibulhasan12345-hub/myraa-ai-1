package com.example.build

import com.example.core.security.FirebaseIdTokenFetcher
import com.example.data.model.BuildJobStatus
import com.example.data.model.BuildType
import com.example.data.model.ProjectFile
import com.sun.net.httpserver.HttpServer
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.ByteArrayOutputStream
import java.net.InetSocketAddress
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class BuildServerClientTest {

    @Test
    fun submitBuild_refreshesExpiredTokenOn401_pollsSucceededStatus_andVerifiesDownloadedApk() = runBlocking {
        val fakeApkBytes = ByteArray(256) { idx -> (idx % 251).toByte() }.apply {
            this[0] = 0x50 // 'P'
            this[1] = 0x4B // 'K'
            this[2] = 0x03
            this[3] = 0x04
        }
        val expectedSha = MessageDigest.getInstance("SHA-256")
            .digest(fakeApkBytes)
            .joinToString("") { "%02x".format(Locale.ROOT, it) }

        val tokenCalls = AtomicInteger(0)
        var capturedAppCheckHeader = ""

        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/v1/builds/capabilities") { ex ->
            val body = """
                {
                  "apkBuildReady": true,
                  "androidSdkFound": true,
                  "gradleAvailable": true,
                  "javaAvailable": true,
                  "apksignerFound": true,
                  "sdkRoot": "/opt/android-sdk",
                  "advisoryMessage": "Worker ready"
                }
            """.trimIndent().toByteArray()
            ex.responseHeaders.add("Content-Type", "application/json")
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        server.createContext("/v1/builds") { ex ->
            val auth = ex.requestHeaders.getFirst("Authorization").orEmpty()
            capturedAppCheckHeader = ex.requestHeaders.getFirst("X-Firebase-AppCheck").orEmpty()
            if (auth == "Bearer stale_token") {
                val err = """{"error":"Expired Firebase ID token"}""".toByteArray()
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(401, err.size.toLong())
                ex.responseBody.use { it.write(err) }
                return@createContext
            }
            if (auth != "Bearer fresh_token") {
                ex.sendResponseHeaders(401, -1)
                return@createContext
            }

            if (ex.requestMethod == "POST") {
                val body = """
                    {
                      "jobId": "job_abc123",
                      "projectId": "proj_1",
                      "status": "QUEUED",
                      "buildType": "DEBUG",
                      "appName": "DemoApp",
                      "packageName": "com.myraa.demo",
                      "versionName": "1.0.0",
                      "versionCode": 1,
                      "logs": "Queued on worker",
                      "errorSummary": "",
                      "durationMs": 0,
                      "artifact": null
                    }
                """.trimIndent().toByteArray()
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(202, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
        }
        server.createContext("/v1/builds/job_abc123") { ex ->
            val body = """
                {
                  "jobId": "job_abc123",
                  "projectId": "proj_1",
                  "status": "SUCCEEDED",
                  "buildType": "DEBUG",
                  "appName": "DemoApp",
                  "packageName": "com.myraa.demo",
                  "versionName": "1.0.0",
                  "versionCode": 1,
                  "logs": "BUILD SUCCESSFUL",
                  "errorSummary": "",
                  "durationMs": 4200,
                  "artifact": {
                    "jobId": "job_abc123",
                    "fileName": "demoapp-debug-1.0.0.apk",
                    "downloadPath": "/v1/artifacts/job_abc123/apk",
                    "sha256": "$expectedSha",
                    "sizeBytes": ${fakeApkBytes.size},
                    "buildType": "DEBUG",
                    "apkVerified": true,
                    "signatureVerified": true,
                    "expiresAtEpochMs": 9999999999999
                  }
                }
            """.trimIndent().toByteArray()
            ex.responseHeaders.add("Content-Type", "application/json")
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        server.createContext("/v1/artifacts/job_abc123/apk") { ex ->
            ex.responseHeaders.add("Content-Type", "application/vnd.android.package-archive")
            ex.sendResponseHeaders(200, fakeApkBytes.size.toLong())
            ex.responseBody.use { it.write(fakeApkBytes) }
        }
        server.start()

        try {
            val baseUrl = "http://127.0.0.1:${server.address.port}"
            val okHttp = OkHttpClient.Builder()
                .connectTimeout(2, TimeUnit.SECONDS)
                .readTimeout(5, TimeUnit.SECONDS)
                .build()
            val client = BuildServerClient(
                httpClient = okHttp,
                tokenFetcher = FirebaseIdTokenFetcher { forceRefresh ->
                    tokenCalls.incrementAndGet()
                    if (forceRefresh) "fresh_token" else "stale_token"
                },
                appCheckTokenProvider = { "appcheck_test_jwt" }
            )

            val caps = client.getBuildCapabilities(baseUrl).getOrThrow()
            assertTrue(caps.apkBuildReady)
            assertEquals("/opt/android-sdk", caps.sdkRoot)

            val queued = client.submitBuild(
                baseUrl = baseUrl,
                projectId = "proj_1",
                buildType = BuildType.DEBUG,
                appName = "DemoApp",
                packageName = "com.myraa.demo",
                versionName = "1.0.0",
                versionCode = 1,
                files = listOf(ProjectFile(path = "settings.gradle.kts", content = "rootProject.name = \"DemoApp\""))
            ).getOrThrow()

            assertEquals("job_abc123", queued.jobId)
            assertEquals(BuildJobStatus.QUEUED, queued.status)
            assertEquals("appcheck_test_jwt", capturedAppCheckHeader)
            assertTrue(tokenCalls.get() >= 2)

            val finished = client.getBuildStatus(baseUrl, queued.jobId).getOrThrow()
            assertEquals(BuildJobStatus.SUCCEEDED, finished.status)
            val artifact = finished.artifact
            assertNotNull(artifact)
            assertEquals("$baseUrl/v1/artifacts/job_abc123/apk", artifact!!.downloadUrl)

            val out = ByteArrayOutputStream()
            val verified = client.downloadVerifiedApk(artifact.downloadUrl, artifact.sha256, out).getOrThrow()
            assertEquals(fakeApkBytes.size.toLong(), verified.bytesWritten)
            assertEquals(expectedSha, verified.sha256Hex)
            assertEquals(fakeApkBytes.toList(), out.toByteArray().toList())
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun downloadVerifiedApk_rejectsChecksumMismatchAndNonZipHeader() = runBlocking {
        val corruptApkBytes = ByteArray(128) { 0x11 }.apply {
            this[0] = 0x50
            this[1] = 0x4B
            this[2] = 0x03
            this[3] = 0x04
        }
        val nonZipBytes = "NOT_AN_APK_FILE_PAYLOAD_PADDING_TO_EXCEED_64_BYTES_LIMIT_1234567890".toByteArray()
        val nonZipSha = MessageDigest.getInstance("SHA-256")
            .digest(nonZipBytes)
            .joinToString("") { "%02x".format(Locale.ROOT, it) }

        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/v1/artifacts/bad_sha/apk") { ex ->
            ex.sendResponseHeaders(200, corruptApkBytes.size.toLong())
            ex.responseBody.use { it.write(corruptApkBytes) }
        }
        server.createContext("/v1/artifacts/bad_magic/apk") { ex ->
            ex.sendResponseHeaders(200, nonZipBytes.size.toLong())
            ex.responseBody.use { it.write(nonZipBytes) }
        }
        server.start()

        try {
            val baseUrl = "http://127.0.0.1:${server.address.port}"
            val client = BuildServerClient(
                httpClient = OkHttpClient(),
                tokenProvider = { "valid_token" },
                appCheckTokenProvider = { null }
            )

            val badShaResult = client.downloadVerifiedApk(
                downloadUrl = "$baseUrl/v1/artifacts/bad_sha/apk",
                expectedSha256 = "0".repeat(64),
                outputStream = ByteArrayOutputStream()
            )
            assertTrue(badShaResult.isFailure)
            assertTrue(badShaResult.exceptionOrNull()?.message.orEmpty().contains("SHA-256", ignoreCase = true))

            val badMagicResult = client.downloadVerifiedApk(
                downloadUrl = "$baseUrl/v1/artifacts/bad_magic/apk",
                expectedSha256 = nonZipSha,
                outputStream = ByteArrayOutputStream()
            )
            assertTrue(badMagicResult.isFailure)
            assertTrue(badMagicResult.exceptionOrNull()?.message.orEmpty().contains("magic header", ignoreCase = true))
        } finally {
            server.stop(0)
        }
    }
}
