package org.anii.app

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import android.net.Uri
import androidx.work.*
import com.dokar.quickjs.QuickJs
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.util.UUID

private fun newId() = UUID.randomUUID().toString().replace("-", "")
private fun args(vararg pairs: Pair<String, Any?>) = JSONObject(mapOf(*pairs))

// One atomic envelope per configured server, excluded by the existing backup allowlist.
// The worker and foreground share the same process, lock and durable receipts.
private class Plans(context: Context) : SQLiteOpenHelper(context, "plans.db", null, 1) {
    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL("CREATE TABLE plans (server TEXT PRIMARY KEY, body TEXT NOT NULL)")
    }
    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) = Unit
}

data class SyncCounts(val pending: Int, val conflicts: Int, val synced: Long, val quarantine: Boolean)

data class ResetReview(val server: String, val version: String)

class Offline(private val context: Context, private val server: String,
              private val enqueue: ((String) -> Unit)? = null) {
    companion object {
        private val storage = Mutex()
        private val network = Mutex()
        private val engine = Mutex()
        private var runtime: QuickJs? = null
    }
    fun belongsTo(url: String) = server == url
    private fun today(state: JSONObject) = LocalDate.now(ZoneId.of(state.getString("timeZone"))).toString()

    // The bundled projection has no host bindings or network access. Serialize
    // input as a quoted JSON string, never as executable JavaScript.
    private suspend fun run(state: JSONObject?, input: JSONObject): String {

        // Only older completions need registration dates. QuickJS has no Intl.
        if (state != null && state.rows("pending").any {
                val action = it.optJSONObject("command")?.optJSONObject("action")
                action?.text("op") == "state" && action.optBoolean("on") && !action.has("profilesSeen")
            }) {
            val zone = ZoneId.of(input.optJSONObject("page")?.text("timeZone") ?: state.getString("timeZone"))
            val days = JSONObject()
            fun addProfile(record: JSONObject) {
                if (record.text("kind") != "profiles") return
                val created = record.optJSONObject("value")?.text("created_at") ?: return
                val instant = Instant.parse(created.replace(' ', 'T') + "Z")
                days.put(record.getString("publicId"), instant.atZone(zone).toLocalDate().toString())
            }
            val records = state.getJSONObject("records")
            records.keys().forEach { addProfile(records.getJSONObject(it)) }
            input.rows("records").forEach(::addProfile)
            input.put("registrationDays", days)
        }
        val command = "JSON.stringify(Planner.run(JSON.parse(" + JSONObject.quote(state?.toString() ?: "null") +
            "),JSON.parse(" + JSONObject.quote(input.toString()) + ")))"
        return engine.withLock {
            val js = runtime ?: QuickJs.create(Dispatchers.Default).also {
                val source = context.assets.open("planner.js").bufferedReader().use { reader -> reader.readText() }
                try { it.evaluate<String>(source + "\n'loaded'") }
                catch (e: Exception) { it.close(); throw e }
                runtime = it
            }
            js.evaluate<String>(command)
        }
    }
    // SQLiteOpenHelper only implements AutoCloseable on newer Android versions.
    private inline fun <T> withPlans(block: (Plans) -> T): T {
        val helper = Plans(context)
        return try { block(helper) } finally { helper.close() }
    }
    // Avoid the CursorWindow size limit on larger replicas.
    private fun readBody(db: SQLiteDatabase) =
        db.compileStatement("SELECT coalesce((SELECT body FROM plans WHERE server=?),'')").use {
            it.bindString(1,server)
            it.simpleQueryForString()
        }
    private suspend fun <T> access(block: suspend (JSONObject?) -> Pair<JSONObject?, T>): T = withContext(Dispatchers.IO) {
        storage.withLock {
            withPlans { helper ->
                val db = helper.writableDatabase
                val body = readBody(db)
                val state = if (body.isBlank()) null else JSONObject(body)
                val (next, result) = block(state)
                if (next != null) db.execSQL("INSERT OR REPLACE INTO plans(server,body) VALUES(?,?)", arrayOf(server,next.toString()))
                result
            }
        }
    }
    suspend fun state() = access { null to it }
    suspend fun status() = access { state ->
        val pending = state?.rows("pending").orEmpty()
        // Most reads have no conflicts. An edit whose Task disappeared can
        // also need Save as new before its own upload has been attempted.
        val conflicts = if (state != null && pending.any { row ->
            val action = row.getJSONObject("command").getJSONObject("action")
            row.has("problem") || (action.text("kind") == "editTask" &&
                !state.getJSONObject("records").has(action.text("publicId")))
        }) run(state, args("type" to "reviewCount")).toInt() else 0
        null to SyncCounts(pending.size, conflicts, state?.optLong("synced") ?: 0L, state?.optBoolean("quarantine") == true)
    }

    // Verify the exact Pending changes the user reviewed. The conditional
    // delete also protects a replacement between the read and the write.
    suspend fun reset(expected: ResetReview) = withContext(Dispatchers.IO) {
        val stale = "The local plan changed. Nothing was discarded. Review the current changes."
        check(expected.server == server) { stale }
        network.withLock { storage.withLock {
            withPlans { helper ->
                val db = helper.writableDatabase
                val body = readBody(db)
                check(body.isNotBlank()) { stale }
                run(JSONObject(body), args("type" to "checkReset", "version" to expected.version))
                check(db.delete("plans","server=? AND body=?",arrayOf(server,body)) == 1) { stale }
            }
        } }
    }
    private fun query(params: String): JSONObject {
        val uri = Uri.parse("https://local/?$params")
        return JSONObject(uri.queryParameterNames.associateWith { uri.getQueryParameter(it) })
    }
    private suspend fun readView(state: JSONObject, day: String, screen: String, params: String, profile: Int) =
        JSONObject(run(state, args("type" to "view", "day" to day, "profileId" to profile,
            "view" to screen, "query" to query(params))))

    suspend fun view(screen: String, params: String, profile: Int) = access { state ->
        null to state?.let { Snapshot(readView(it, today(it), screen, params, profile)) }
    }

    // Build all five tabs from one SQLite read, with one profile and date.
    // Custom Calendar ranges and history have their own query, but still show
    // the bottom bar and must allow an immediate return to any default tab.
    suspend fun screens(screen: String, params: String, profile: Int) = access { state ->
        null to state?.let {
            val day = today(it)
            val tabs = if (screen in planningTabs || screen == "completed")
                unpackTabs(readView(it, day, "tabs", "", profile)) else emptyMap()
            val current = tabs[screen]?.takeIf { params.isEmpty() }
                ?: Snapshot(readView(it, day, screen, params, profile))
            current to tabs
        }
    }

    // Schedule only after the durable write. A worker starting immediately
    // can read the newly committed envelope without racing the foreground.
    private suspend fun <T> commit(mutate: suspend (JSONObject) -> Pair<JSONObject, T>): T =
        withContext(Dispatchers.IO) {
            val (result, eligible) = access { state ->
                val (next, value) = mutate(checkNotNull(state) { "Connect to download your plan first." })
                next to (value to (run(next, args("type" to "outgoing")) != "null"))
            }
            if (eligible) {
                // The command already committed. Foreground sync can retry
                // even when constructing or enqueuing the worker fails.
                try {
                    if (enqueue != null) enqueue(server) else schedule()
                } catch (e: kotlinx.coroutines.CancellationException) {
                    throw e
                } catch (e: Exception) {
                    android.util.Log.w("ANII", "Background sync could not be scheduled", e)
                }
            }
            result
        }
    suspend fun save(screen: String, params: String, profile: Int, action: String, fields: Map<String,String>) = commit { state ->
        val input = args("type" to "save","day" to today(state),"profileId" to profile,"view" to screen,
            "action" to action,"fields" to JSONObject(fields),"query" to query(params),"ids" to JSONArray(List(5) { newId() }))
        val result = JSONObject(run(state,input))
        result.getJSONObject("state") to result.getJSONObject("result")
    }
    suspend fun reviewSnapshot() = access { state ->
        val result = state?.let { JSONObject(run(it, args("type" to "reviewReset"))) }
        val reset = if (result == null || result.isNull("version")) null else ResetReview(server, result.getString("version"))
        null to (result?.rows("items").orEmpty() to reset)
    }
    suspend fun review() = reviewSnapshot().first
    suspend fun resolve(id: String, choice: String, text: String?, version: String? = null) = commit { state ->
        val options = args("type" to "resolve","id" to id,"choice" to choice,"newId" to newId())
        if (choice == "copy" || choice == "author") {
            val attempts = state.rows("pending").count { it.has("problem") }
            options.put("retryIds",JSONArray(List(attempts) { newId() }))
        }
        if (version != null) options.put("version",version)
        if (text != null) options.put("text",text)
        JSONObject(run(state,options)) to Unit
    }

    suspend fun sync(
        profile: Int,
        upload: suspend ApiClient.(String) -> JSONObject = ApiClient::push
    ) = withContext(Dispatchers.IO) {
        network.withLock {
            val api = ApiClient(server,profile)
            var more: Boolean
            do {
                val previous = state()
                if (previous?.optBoolean("quarantine") == true) break
                val sent = previous?.let { run(it,args("type" to "outgoing")) }?.takeUnless { it=="null" }
                val base = previous?.let { args("identity" to it.getJSONObject("identity"), "cursor" to it.getLong("cursor")) }
                var step = JSONObject(run(null, args("type" to "exchange", "base" to base, "upload" to (sent != null))))
                var records = JSONArray()
                var results: JSONArray? = null
                var page: JSONObject? = null
                while (step.getString("kind") != "publish") {
                    val response = when (step.getString("kind")) {
                        "quarantine" -> {
                            access { current -> current?.put("quarantine", true) to Unit }
                            return@withLock
                        }
                        "push" -> api.upload(checkNotNull(sent)).also { results = it.optJSONArray("results") }
                        "verify" -> api.sync(step.getJSONObject("request"))
                        "pull" -> {
                            val request = step.getJSONObject("request")
                            if (!request.has("page")) records = JSONArray()
                            api.sync(request).also { reply ->
                                if (!reply.has("error")) {
                                    val rows = reply.getJSONArray("records")
                                    for (i in 0 until rows.length()) records.put(rows.getJSONObject(i))
                                    reply.remove("records")
                                    page = reply
                                }
                            }
                        }
                        else -> error("Unknown sync step")
                    }
                    // The shared planner decides how to progress. Keep page bodies
                    // and receipt data native until the final atomic publication.
                    val metadata = JSONObject(response, arrayOf("error","verified","serverId","generation","cursor","next"))
                    step = JSONObject(run(null, args("type" to "exchange", "step" to step, "reply" to metadata)))
                }
                val packet = args("type" to "publish", "page" to checkNotNull(page), "records" to records,
                    "full" to step.getBoolean("full"), "profileId" to profile, "deviceId" to (previous?.text("deviceId") ?: newId()))
                if (sent != null) packet.put("sent", JSONObject(sent)).put("results", results)
                more = access { current ->
                    val next = JSONObject(run(current,packet))
                    next to (next.getJSONArray("pending").length()>0 && run(next,args("type" to "outgoing"))!="null")
                }
            } while (more)
        }
    }
    private fun schedule() {
        val work = OneTimeWorkRequestBuilder<SyncWorker>()
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .setInputData(workDataOf("server" to server)).build()
        // Wait for WorkManager to durably record the request before reporting success.
        WorkManager.getInstance(context).enqueueUniqueWork("sync-$server",ExistingWorkPolicy.APPEND_OR_REPLACE,work).result.get()
    }
}

class SyncWorker(context: Context, parameters: WorkerParameters) : CoroutineWorker(context,parameters) {
    override suspend fun doWork(): Result {
        val prefs = applicationContext.getSharedPreferences("connection",0)
        val server = inputData.getString("server") ?: return Result.failure()
        if (prefs.getString("server","") != server) return Result.success()
        val plan = Offline(applicationContext,server)
        return try {
            if (plan.state()?.getJSONArray("pending")?.length() != 0) plan.sync(prefs.getInt("profile",0))
            Result.success()
        } catch (e: kotlinx.coroutines.CancellationException) { throw e }
        catch (_: Exception) { Result.retry() }
    }
}
