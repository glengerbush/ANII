package org.anii.app

import org.json.JSONObject

/** Identifies what the user actually reviewed, including the server's plan generation. */
data class PlanOrigin(val plan: String, val actor: String, val profile: Int, val day: String, val revision: Long) {
    val valid get() = plan.isNotBlank() && actor.isNotBlank() && profile > 0 && day.isNotBlank() && revision >= 0
    fun fields() = mapOf("planId" to plan, "actorKey" to actor, "profileId" to profile.toString(),
        "planDate" to day, "planRevision" to revision.toString())
    companion object {
        fun from(raw: JSONObject) = PlanOrigin(raw.text("planId"), raw.text("actorKey"),
            raw.optInt("profileId"), raw.text("planDate"), raw.optLong("planRevision", -1))
    }
}

class PlanCheck(val result: JSONObject) {
    private val source = result.getJSONObject("origin")
    val origin = PlanOrigin.from(source)
    fun matches(current: PlanOrigin?) = origin.valid && origin == current
    fun choice(id: Int, action: String): Map<String, String> {
        val row = source.getJSONObject("tasks").getJSONObject(id.toString())
        check(row.getInt("id") == id && row.text("taskKey").isNotBlank() && row.getLong("taskRevision") > 0)
        return origin.fields() + mapOf("taskId" to id.toString(), "choice" to action,
            "settingsKey" to source.text("settingsKey"),
            "taskKey" to row.getString("taskKey"), "taskRevision" to row.getLong("taskRevision").toString())
    }
}
