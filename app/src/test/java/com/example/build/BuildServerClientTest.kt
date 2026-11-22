package com.example.build

import com.example.core.security.FirebaseIdTokenFetcher
import com.example.data.model.BuildJobStatus
import com.example.data.model.BuildType
import com.example.data.model.ProjectFile
import com.sun.net.httpserver.HttpServer
import kotlinx.coroutines.runBlocking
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
import java.util.concurrent.TimeUnit

@RunWith(RobolectricTestRunner::class)
@Config(manifest = Config.NONE, sdk = [36])
class BuildServerClientTest {

    @Test
    fun submitBuildPollAndDownloadVerifiedApk_workEndToEndWithTokenRefreshAndSha256Check() = runBlocking {
        val fakeApkBytes = byteArrayOf(0x50, 0x4B, 0x03, 0x04) + "MYRAA_FAKE_APK_ARCHIVE".toByteArray()
        val expectedSha = MessageDigest.getInstance("SHA-256")
            .digest(fakeApkBytes)
            .joinToString("") { "%02x".format(it) }

        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/v1/builds") { ex ->
            val auth = ex.requestHeaders.getFirst("Authorization").orEmpty()
            if (auth != "Bearer refreshed_token") {
                val err = """{"error":"Expired Firebase ID token."}""".toByteArray()
                ex.sendResponseHeaders(401, err.size.toLong())
                ex.responseBody.use { it.write(err) }
                return@createContext
            }
            val path = ex.requestURI.path
            if (ex.requestMethod == "POST" && path == "/v1/builds") {
                val body = """
                    {
                      "jobId": "job_test_001",
                      "status": "QUEUED",
                      "logs": "Queued job_test_001",
                      "errorSummary": "",
                      "durationMs": 0,
                      "artifact": null
                    }
                """.trimIndent().toByteArray()
                ex.sendResponseHeaders(202, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            } else if (ex.requestMethod == "GET" && path == "/v1/builds/job_test_001") {
                val body = """
                    {
                      "jobId": "job_test_001",
                      "status": "SUCCEEDED",
                      "logs": "BUILD SUCCEEDED",
                      "errorSummary": "",
                      "durationMs": 4200,
                      "artifact": {
                        "jobId": "job_test_001",
                        "fileName": "myraa-debug-1.0.0.apk",
                        "downloadPath": "/v1/artifacts/job_test_001/apk",
                        "sha256": "$expectedSha",
                        "sizeBytes": ${fakeApkBytes.size},
                        "buildType": "DEBUG",
                        "apkVerified": true,
                        "signatureVerified": true,
                        "expiresAtEpochMs": 9999999999999
                      }
                    }
                """.trimIndent().toByteArray()
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            } else {
                ex.sendResponseHeaders(404, -1)
            }
        }
        server.createContext("/v1/artifacts/job_test_001/apk") { ex ->
            val auth = ex.requestHeaders.getFirst("Authorization").orEmpty()
            if (auth != "Bearer refreshed_token") {
                ex.sendResponseHeaders(401, -1)
                return@createContext
            }
            ex.sendResponseHeaders(200, fakeApkBytes.size.toLong())
            ex.responseBody.use { it.write(fakeApkBytes) }
        }
        server.start()

        try {
            val baseUrl = "http://127.0.0.1:${server.address.port}"
            val okHttp = okhttp3.OkHttpClient.Builder()
                .connectTimeout(2, TimeUnit.SECONDS)
                .readTimeout(4, TimeUnit.SECONDS)
                .build()
            val client = BuildServerClient(
                httpClient = okHttp,
                tokenFetcher = FirebaseIdTokenFetcher { forceRefresh ->
                    if (forceRefresh) "refreshed_token" else "expired_token"
                },
                appCheckTokenProvider = { null }
            )

            val queued = client.submitBuild(
                baseUrl = baseUrl,
                projectId = "proj_1",
                buildType = BuildType.DEBUG,
                appName = "Myraa",
                packageName = "com.example.myraa",
                versionName = "1.0.0",
                versionCode = 1,
                files = listOf(ProjectFile(path = "settings.gradle.kts", content = "rootProject.name = \"Myraa\""))
            ).getOrThrow()
            assertEquals("job_test_001", queued.jobId)
            assertEquals(BuildJobStatus.QUEUED, queued.status)

            val done = client.getBuildStatus(baseUrl, "job_test_001").getOrThrow()
            assertEquals(BuildJobStatus.SUCCEEDED, done.status)
            val artifact = done.artifact
            assertNotNull(artifact)
            assertEquals("$baseUrl/v1/artifacts/job_test_001/apk", artifact!!.downloadUrl)
            assertEquals(expectedSha, artifact.sha256)

            val out = ByteArrayOutputStream()
            val downloaded = client.downloadVerifiedApk(artifact.downloadUrl, artifact.sha256, out).getOrThrow()
            assertEquals(fakeApkBytes.size.toLong(), downloaded.bytesWritten)
            assertEquals(expectedSha, downloaded.sha256Hex)
            assertEquals(fakeApkBytes.toList(), out.toByteArray().toList())

            val badShaResult = client.downloadVerifiedApk(
                artifact.downloadUrl,
                "0".repeat(64),
                ByteArrayOutputStream()
            )
            assertTrue(badShaResult.isFailure)
        } finally {
            server.stop(0)
        }
    }
}
