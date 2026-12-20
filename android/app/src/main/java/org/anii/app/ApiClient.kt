package org.anii.app

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URI

fun JSONObject.text(key: String, fallback: String = ""): String = if (isNull(key)) fallback else optString(key, fallback)
fun JSONObject.rows(key: String): List<JSONObject> = optJSONArray(key)?.let { array -> (0 until array.length()).mapNotNull { array.optJSONObject(it) } } ?: emptyList()
fun JSONObject.ids(key: String): Set<Int> = optJSONArray(key)?.let { array -> (0 until array.length()).map { array.optInt(it) }.toSet() } ?: emptySet()

class ProposalReviewRequired(val id: Int, val payload: String, message: String) : Exception(message)

data class Snapshot(val raw: JSONObject) {
    val data: JSONObject = raw.getJSONObject("data")
    val profiles = raw.rows("profiles")
    val people = profiles.map { PersonName(it.getInt("id"), it.getString("name")) }
    val profileId = raw.getJSONObject("activeProfile").getInt("id")
    val profileName = raw.getJSONObject("activeProfile").getString("name")
    val date = raw.getString("currentDate")
    val planId = raw.text("planId")
    val actorKey = raw.getJSONObject("activeProfile").text("key")
    val origin = PlanOrigin(planId, actorKey, profileId, date, raw.optLong("planRevision", -1))
    val tasks by lazy { data.rows("tasks").map(::Task) }
    val completedTasks by lazy { data.rows("completedTasks").map(::Task) }
    val availableTasks get() = data.rows("allTasks").map(::Task)
    val calendarCandidates get() = data.rows("searchTasks").map(::Task)
    fun taskDetails(id: Int) = TaskDetails(data.optJSONObject("taskMeta")?.optJSONObject(id.toString()))

    // Keep the current history page and publish a new snapshot for Compose.
    fun revisedProposal(review: ProposalReviewRequired): Snapshot {
        val updated = Snapshot(JSONObject(raw.toString()))
        val row = updated.data.rows("messages").firstOrNull {
            it.optInt("proposal_id") == review.id && it.text("status") == "pending"
        } ?: return this
        row.put("payload", review.payload)
        return updated
    }
}

class ApiClient(private val server: String, private val profileId: Int) {
    suspend fun read(view: String, query: String = ""): Snapshot {
        val data = request(view, query, null)
        require(data.optInt("apiVersion") == 1) { "This server needs a compatible ANII update (0.6.0 or later)." }
        return Snapshot(data)
    }
    suspend fun act(view: String, query: String, action: String, fields: Map<String, String>): JSONObject =
        request(view, query, JSONObject().put("action", action).put("fields", JSONObject(fields)).toString(), action == "sanity")

    suspend fun sync(body: JSONObject) = request("sync", "", body.toString())
    // Send exactly the JSON measured by the planner. JSONObject can re-escape strings.
    suspend fun push(serialized: String) = request("sync", "", serialized)

    private suspend fun request(view: String, query: String, body: String?, sanity: Boolean = false): JSONObject = withContext(Dispatchers.IO) {
        val path = if (view == "sync") "sync" else "mobile/$view"
        val connection = URI("$server/api/$path${if (query.isEmpty()) "" else "?$query"}").toURL().openConnection() as HttpURLConnection
        try {
            connection.connectTimeout = if (view == "sync") 5_000 else 10_000
            connection.readTimeout = if (view == "chat" || sanity) 180_000 else 30_000
            connection.instanceFollowRedirects = false
            connection.setRequestProperty("Accept", "application/json")
            connection.setRequestProperty("X-ANII-Client", if (view == "sync") "sync-v1" else "android-v1")
            if (profileId > 0) connection.setRequestProperty("Cookie", "life_profile=$profileId")
            if (body != null) {
                connection.requestMethod = "POST"
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json; charset=utf-8")
                connection.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            }
            val code = connection.responseCode
            if (code in 300..399) error("Server redirected the request. Use its final URL; proxy login pages are not supported by this client.")
            if (code == 401 || code == 403) error("Server denied access. Check your network or proxy access settings.")
            val text = (if (code in 200..299) connection.inputStream else connection.errorStream)?.bufferedReader()?.use { it.readText() } ?: ""
            val result = try { JSONObject(text) } catch (_: Exception) { error("This address did not return ANII data. Check the server URL and update the server to 0.6.0 or later.") }
            if (view == "chat" && code == 409) result.optJSONObject("reviewRequired")?.let {
                throw ProposalReviewRequired(it.getInt("id"), it.getString("payload"), result.getString("error"))
            }
            if (code !in 200..299 && !(view == "sync" && code == 409)) error(result.text("error", "Server error ($code). Try again."))
            result
        } finally { connection.disconnect() }
    }
}
