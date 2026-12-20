package org.anii.app

import org.json.JSONArray
import org.json.JSONObject

internal val planningTabs = listOf("now", "backlog", "chores", "projects", "calendar")

// The planner sends shared task rows once. Reuse the JSON objects in the
// same shape as an individual view, preserving each list's order.
internal fun unpackTabs(raw: JSONObject): Map<String, Snapshot> {
    val data = raw.getJSONObject("data")
    val shared = data.getJSONObject("shared")
    val tasks = shared.rows("allTasks").associateBy { it.getInt("id") }
    val keys = raw.keys().asSequence().toList().toTypedArray()
    return planningTabs.associateWith { tab ->
        val page = data.getJSONObject(tab)
        if (tab == "now" || tab == "backlog") {
            shared.keys().forEach { page.put(it, shared.get(it)) }
        }
        if (tab == "backlog" || tab == "calendar") {
            for (field in listOf("tasks", if (tab == "backlog") "completedTasks" else "searchTasks")) {
                val ids = page.getJSONArray(field)
                val rows = JSONArray()
                for (i in 0 until ids.length()) rows.put(tasks.getValue(ids.getInt(i)))
                page.put(field, rows)
            }
        }
        Snapshot(JSONObject(raw, keys).put("data", page))
    }
}
