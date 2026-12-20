package org.anii.app

import android.app.Application
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import org.json.JSONObject

class AppModel @JvmOverloads constructor(application: Application, private val saved: SavedStateHandle = SavedStateHandle()) : AndroidViewModel(application) {
    private val prefs = application.getSharedPreferences("connection", 0)
    var server by mutableStateOf(prefs.getString("server", "") ?: ""); private set
    var profileId by mutableStateOf(prefs.getInt("profile", 0)); private set
    var screen by mutableStateOf(saved.get<String>("screen") ?: "now"); private set
    var query by mutableStateOf(saved.get<String>("query").orEmpty()); private set
    private fun destination(view: String, params: String = "") {
        saved["screen"] = view
        saved["query"] = params
        screen = view
        query = params
        checkResult = null
    }
    var snapshot by mutableStateOf<Snapshot?>(null); private set
    var busy by mutableStateOf(false); private set
    var message by mutableStateOf(""); private set
    var error by mutableStateOf(""); private set
    var sharedText by mutableStateOf("")
    var checkResult by mutableStateOf<PlanCheck?>(null)
    private var tabs: Map<String, Snapshot> = emptyMap()
    private fun display(next: Snapshot?, pages: Map<String, Snapshot> = emptyMap()) {
        tabs = pages
        if (checkResult?.matches(next?.origin) != true) checkResult = null
        snapshot = next
        if (next != null) profileId = next.profileId
    }
    fun resolveConcern(check: PlanCheck, id: Int, choice: String) {
        if (checkResult !== check || !check.matches(snapshot?.origin) || check.origin.profile != profileId || screen != "now") {
            checkResult = null
            error = "The plan changed. Run Check plan again."
            return
        }
        act("concern", check.choice(id, choice)) { checkResult = null }
    }
    private var loading: Job? = null
    private val api get() = ApiClient(server, profileId)
    private val local get() = Offline(getApplication(),server)
    val drafts = CaptureDrafts(application.getSharedPreferences("local-drafts", 0))
    fun sendCapture(source: Snapshot, sent: CaptureDraft) {
        if (source !== snapshot || source.profileId != profileId || sent.owner.isEmpty() ||
            sent.owner != captureOwner(server, source.planId, source.actorKey) || drafts.read(sent.owner) != sent) return
        act("send", mapOf("content" to sent.text, "actorKey" to source.actorKey)) { result ->
            if (result.optBoolean("saved") && result.optLong("messageId") > 0) drafts.acknowledge(sent)
        }
    }
    var pending by mutableStateOf(0); private set
    var conflicts by mutableStateOf(0); private set
    var synced by mutableStateOf(0L); private set
    var offline by mutableStateOf(false); private set
    var quarantine by mutableStateOf(false); private set
    var syncing by mutableStateOf(false); private set
    var review by mutableStateOf(emptyList<JSONObject>()); private set
    private var syncAgain = false
    private val planning get() = screen != "settings" && screen != "chat"
    init { if (server.isNotEmpty()) refresh() }

    // Connection changes can finish while a background read is suspended.
    // Publish on the main thread only if the same plan still owns the result.
    internal suspend fun <T> publishLocal(repo: Offline, read: suspend Offline.() -> T, publish: (T) -> Unit): Boolean {
        val result = repo.read()
        if (!repo.belongsTo(server)) return false
        publish(result)
        return true
    }
    private suspend fun updateStatus(repo: Offline) = publishLocal(repo, Offline::status, ::displayStatus)
    private fun displayStatus(status: SyncCounts?) {
        pending = status?.pending ?: 0
        conflicts = status?.conflicts ?: 0
        synced = status?.synced ?: 0L
        quarantine = status?.quarantine == true
    }
    private suspend fun showLocal(repo: Offline): Boolean {
        if (!planning) return false
        val before = Triple(screen,query,profileId)
        val (next, pages) = repo.screens(screen, query, profileId) ?: return false
        if (!repo.belongsTo(server) || profileId != before.third) return true
        // A tap may have changed tabs while sync was reading. Publish the
        // refreshed batch on the selected tab without navigating back.
        if (query.isEmpty() && screen in pages) {
            display(pages.getValue(screen), pages)
        } else if (screen == before.first && query == before.second) {
            if (next.raw.text("redirect") == "projects") destination("projects")
            display(next, pages)
        }
        return true
    }
    fun sync() {
        if (server.isBlank() || quarantine) return
        if (syncing) { syncAgain = true; return }
        val repo = local
        syncing = true
        viewModelScope.launch {
            try {
                val wasOffline = offline
                val connected = try {
                    repo.sync(profileId)
                    true
                } catch (e: Exception) {
                    if (e is CancellationException) throw e
                    false
                }
                if (!updateStatus(repo)) return@launch
                offline = !connected
                if (!connected && synced == 0L) error = "Offline setup unavailable. Connect to an updated ANII server."
                if (connected && wasOffline && screen == "chat" && !busy) refresh()
                if (!busy && synced != 0L) showLocal(repo)
                if (review.isNotEmpty()) updateReview(repo)
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (repo.belongsTo(server)) error = e.message ?: "Could not read the local plan."
            } finally {
                syncing = false
                if (syncAgain) { syncAgain = false; sync() }
            }
        }
    }
    var resetReview by mutableStateOf<ResetReview?>(null); private set
    private suspend fun updateReview(repo: Offline) = publishLocal(repo, Offline::reviewSnapshot) { (items, reset) ->
        review = items
        resetReview = reset
    }
    fun loadReview() {
        val repo = local
        resetReview = null
        viewModelScope.launch {
            try {
                updateReview(repo)
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (repo.belongsTo(server)) error = e.message ?: "Could not read local changes."
            }
        }
    }
    suspend fun exportPending(): String {
        val url = server
        val items = Offline(getApplication(),url).state()?.getJSONArray("pending") ?: org.json.JSONArray()
        return JSONObject().put("pending",items).put("captureDrafts",drafts.export(url)).toString(2)
    }
    fun resetLocal(expected: ResetReview) {
        val repo = local
        if (!quarantine || !repo.belongsTo(expected.server)) return
        resetReview = null
        viewModelScope.launch {
            try {
                repo.reset(expected)
                if (!updateStatus(repo)) return@launch
                review = emptyList()
                display(null)
                refresh()
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (repo.belongsTo(server)) {
                    error = "Could not reset the local plan. Review the current changes."
                    if (updateStatus(repo)) loadReview()
                }
            }
        }
    }
    fun resolve(id: String, choice: String, text: String?, version: String) {
        val repo = local
        viewModelScope.launch {
            try {
                repo.resolve(id,choice,text,version)
                if (!updateReview(repo) || !updateStatus(repo)) return@launch
                showLocal(repo)
                if (repo.belongsTo(server)) sync()
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (repo.belongsTo(server)) error = e.message ?: "Could not resolve this change."
            }
        }
    }

    fun connect(value: String, done: () -> Unit = {}) {
        if (busy) return
        busy = true; error = ""
        viewModelScope.launch {
            try {
                val normalized = normalizeServerUrl(value)
                val id = if (normalized == server) profileId else 0
                val next = ApiClient(normalized, id).read("now")
                check(prefs.edit().putString("server", normalized).putInt("profile", next.profileId).commit()) { "Could not save this connection on your device." }
                if (normalized != server) displayStatus(null)
                server = normalized; destination("now"); display(next)
                offline = false
                review = emptyList()
                resetReview = null
                updateStatus(local)
                sync()
                done()
            } catch (e: Exception) { if (e is CancellationException) throw e; error = e.message ?: "Could not connect. Check the URL and network." }
            finally { busy = false }
        }
    }
    fun navigate(view: String, params: String = "") {
        if (busy) return
        val ready = tabs[view]?.takeIf { params.isEmpty() }
        destination(view, params)
        error = ""
        if (ready != null) {
            display(ready, tabs)
            return
        }
        display(null)
        refresh()
    }
    fun switchProfile(id: Int) {
        if (busy) return
        // Match web navigation. Keep the Calendar date and mode while
        // letting the selected Profile own the new Calendar filter.
        if (screen == "calendar" && id != profileId && query.isNotEmpty()) {
            destination(screen, query.split('&').filterNot { it.startsWith("profile=") }.joinToString("&"))
        }
        profileId = id; prefs.edit().putInt("profile", id).apply(); display(null); refresh()
    }
    fun refresh() {
        if (server.isEmpty() || busy) return
        loading?.cancel(); busy = true; error = ""
        loading = viewModelScope.launch {
            try {
                val repo = local
                updateStatus(repo)
                if (screen == "chat" && synced != 0L) {
                    display(repo.view("chat",query,profileId))
                    if (!offline) {
                        try { display(api.read(screen,query)) }
                        catch (e: Exception) { if (e is CancellationException) throw e; offline = true }
                    }
                } else if (!showLocal(repo)) {
                    display(api.read(screen,query))
                }
                sync()
            }
            catch (e: Exception) { if (e is CancellationException) throw e; error = "Could not refresh. ${e.message ?: "Check your connection."}" }
            finally { busy = false }
        }
    }
    fun act(action: String, fields: Map<String, String>, view: String = screen, params: String = query,
            done: (JSONObject) -> Unit = {}) {
        if (busy) return
        val origin = snapshot?.origin
        // A new task belongs to the day of capture, even if Android resumed
        // yesterday's screen. The local planner (or server) supplies that day.
        val creatingTask = (view == "now" && action == "quickAdd") ||
            (action == "create" && (view == "backlog" || view == "project"))
        val date = snapshot?.date.takeUnless { creatingTask }
        val planId = snapshot?.planId.orEmpty()
        val repo = local
        busy = true; error = ""; message = ""
        viewModelScope.launch {
            var saved = false
            try {
                val payload = buildMap {
                    put("profileId", profileId.toString())
                    if (date != null) put("planDate", date)
                    if (planId.isNotEmpty()) put("planId", planId)
                    putAll(fields)
                }
                val device = view !in listOf("settings","chat") && action !in listOf("sanity","concern") && repo.state()!=null
                val result = if (device) repo.save(view,params,profileId,action,payload) else api.act(view,params,action,payload)
                if (action == "sanity") {
                    val checked = PlanCheck(result)
                    display(api.read(screen,query))
                    check(checked.matches(origin) && checked.matches(snapshot?.origin)) {
                        "The plan changed. Refresh and run Check plan again."
                    }
                    checkResult = checked
                    return@launch
                }
                saved = true
                if (device) {
                    // Close the editor in the same frame that publishes the
                    // updated tabs. A failed read must still acknowledge the write.
                    try {
                        updateStatus(repo)
                        showLocal(repo)
                        message = "Saved on this device"
                    } finally {
                        done(result)
                    }
                } else {
                    done(result)
                    message = if (result.has("aiError") && !result.isNull("aiError")) "Message saved. AI could not finish; retry from Capture." else "Saved"
                    display(api.read(screen,query))
                }
                sync()
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (e is ProposalReviewRequired && action == "accept" && screen == "chat" &&
                    snapshot?.origin == origin && fields["id"] == e.id.toString()) {
                    display(snapshot?.revisedProposal(e))
                }
                if (action == "concern" || action == "sanity") checkResult = null
                error = if (saved) "Saved, but the list could not refresh. Refresh to see the change." else e.message ?: "Could not confirm the change. Refresh before retrying."
            } finally { busy = false }
        }
    }
    val taskLocation: TaskLocation? get() = when (screen) {
        "now" -> TaskLocation.Now
        "backlog" -> TaskLocation.Backlog
        "project" -> snapshot?.data?.optJSONObject("project")?.let { TaskLocation.Project(it.getInt("id")) }
        else -> null
    }
    fun changeTask(task: Task?, change: TaskChange, done: () -> Unit = {}) {
        change.send(TaskTransport { request, completed ->
            val fields = if (task == null || task.publicId.isEmpty()) request.fields
                else request.fields + ("taskKey" to task.publicId)
            act(request.action, fields, request.view, request.query) { completed() }
        }, done)
    }
    fun clearMessage() { message = "" }
}
