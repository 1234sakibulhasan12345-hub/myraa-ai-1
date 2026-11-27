package com.example.build

import com.example.data.model.BuildJobStatus
import com.example.data.model.BuildType
import com.example.data.model.ProjectFile
import com.sun.net.httpserver.HttpServer
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.ByteArrayOutputStream
import java.net.InetSocketAddress
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class BuildServerClientTest {
    private lateinit var server: HttpServer
    private lateinit var baseUrl: String
    private lateinit var client: BuildServerClient
    private val sampleApk = byteArrayOf(0x50, 0x4B, 0x03, 0x04) + "AndroidManifest.xml_classes.dex_sample_apk".toByteArray()
    private val sampleSha: String by lazy {
        MessageDigest.getInstance("SHA-256").digest(sampleApk).joinToString("") { "%02x".format(it) }
    }

    @Before
    fun setUp() {
        server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/v1/builds") { ex ->
            assertEquals("Bearer test_jwt", ex.requestHeaders.getFirst("Authorization"))
            assertEquals("test_app_check", ex.requestHeaders.getFirst("X-Firebase-AppCheck"))
            val body = if (ex.requestMethod == "POST") {
                """
                {
                  "jobId": "job_12345",
                  "projectId": "proj_1",
                  "status": "QUEUED",
                  "buildType": "DEBUG",
                  "appName": "TestApp",
                  "packageName": "com.myraa.testapp",
                  "versionName": "1.0.0",
                  "versionCode": 1,
                  "logs": "Queued",
                  "errorSummary": "",
                  "durationMs": 0,
                  "artifact": null
                }
                """.trimIndent().toByteArray()
            } else {
                """
                {
                  "jobId": "job_12345",
                  "projectId": "proj_1",
                  "status": "SUCCEEDED",
                  "buildType": "DEBUG",
                  "appName": "TestApp",
                  "packageName": "com.myraa.testapp",
                  "versionName": "1.0.0",
                  "versionCode": 1,
                  "logs": "BUILD SUCCEEDED",
                  "errorSummary": "",
                  "durationMs": 2500,
                  "artifact": {
                    "jobId": "job_12345",
                    "fileName": "testapp-debug-1.0.0.apk",
                    "downloadPath": "/v1/artifacts/job_12345/apk",
                    "sha256": "$sampleSha",
                    "sizeBytes": ${sampleApk.size},
                    "buildType": "DEBUG",
                    "apkVerified": true,
                    "signatureVerified": true,
                    "expiresAtEpochMs": 9999999999999
                  }
                }
                """.trimIndent().toByteArray()
            }
            ex.responseHeaders.add("Content-Type", "application/json")
            ex.sendResponseHeaders(if (ex.requestMethod == "POST") 202 else 200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        server.createContext("/v1/artifacts/job_12345/apk") { ex ->
            ex.responseHeaders.add("Content-Type", "application/vnd.android.package-archive")
            ex.sendResponseHeaders(200, sampleApk.size.toLong())
            ex.responseBody.use { it.write(sampleApk) }
        }
        server.start()
        baseUrl = "http://127.0.0.1:${server.address.port}"
        client = BuildServerClient(
            httpClient = OkHttpClient.Builder().connectTimeout(2, TimeUnit.SECONDS).build(),
            tokenProvider = { "test_jwt" },
            appCheckTokenProvider = { "test_app_check" }
        )
    }

    @After
    fun tearDown() {
        server.stop(0)
    }

    @Test
    fun submitPollAndDownloadVerifiedApk_succeeds() = runBlocking {
        val submitted = client.submitBuild(
            baseUrl = baseUrl,
            projectId = "proj_1",
            buildType = BuildType.DEBUG,
            appName = "TestApp",
            packageName = "com.myraa.testapp",
            versionName = "1.0.0",
            versionCode = 1,
            files = listOf(ProjectFile(path = "settings.gradle.kts", content = "rootProject.name = \"TestApp\""))
        ).getOrThrow()

        assertEquals("job_12345", submitted.jobId)
        assertEquals(BuildJobStatus.QUEUED, submitted.status)

        val status = client.getBuildStatus(baseUrl, "job_12345").getOrThrow()
        assertEquals(BuildJobStatus.SUCCEEDED, status.status)
        val art = status.artifact!!
        assertEquals("$baseUrl/v1/artifacts/job_12345/apk", art.downloadUrl)

        val out = ByteArrayOutputStream()
        val downloaded = client.downloadVerifiedApk(art.downloadUrl, art.sha256, out).getOrThrow()
        assertEquals(sampleApk.size.toLong(), downloaded.bytesWritten)
        assertEquals(sampleSha, downloaded.sha256Hex)
        assertArrayEquals(sampleApk, out.toByteArray())
    }

    @Test
    fun downloadVerifiedApk_rejectsShaMismatch() = runBlocking {
        val out = ByteArrayOutputStream()
        val res = client.downloadVerifiedApk("$baseUrl/v1/artifacts/job_12345/apk", "0".repeat(64), out)
        assertTrue(res.isFailure)
        assertTrue(res.exceptionOrNull()!!.message!!.contains("SHA-256 verification failed"))
    }
}
