package org.anii.app

import android.content.SharedPreferences
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.setValue
import org.json.JSONObject
import java.util.UUID

data class CaptureDraft(val owner: String, val text: String, val revision: String)
fun captureOwner(server: String, plan: String, actor: String): String {
    if (server.isBlank() || plan.isBlank() || actor.isBlank()) return ""
    return "capture:$server\n$plan\n$actor"
}

// Paging and recreation share this one source of truth. An earlier response
// cannot clear a newer draft, even when the text has changed back.
class CaptureDrafts(private val prefs: SharedPreferences) {
    private var version by mutableIntStateOf(0)
    fun read(owner: String): CaptureDraft {
        version
        val raw = prefs.getString(owner, null)?.let { JSONObject(it) }
        return CaptureDraft(owner, raw?.text("text").orEmpty(), raw?.text("revision").orEmpty())
    }
    fun write(owner: String, text: String) {
        require(owner.isNotBlank())
        val edit = prefs.edit()
        if (text.isEmpty()) edit.remove(owner)
        else edit.putString(owner, JSONObject().put("revision", UUID.randomUUID().toString()).put("text", text).toString())
        edit.apply()
        version++
    }
    fun acknowledge(sent: CaptureDraft) {
        if (read(sent.owner) == sent) write(sent.owner, "")
    }
    fun export(server: String): JSONObject {
        version
        val result = JSONObject()
        val prefix = "capture:$server\n"
        for ((key, value) in prefs.all) {
            if (value !is String || value.isEmpty()) continue
            if (key.startsWith(prefix)) result.put(key.removePrefix(prefix), JSONObject(value).text("text"))
            // Old drafts lack a plan generation. Preserve them for export only.
            else if (key.startsWith("$server/") && key.removePrefix("$server/").toIntOrNull() != null)
                result.put("legacy profile " + key.removePrefix("$server/"), value)
        }
        return result
    }
}
