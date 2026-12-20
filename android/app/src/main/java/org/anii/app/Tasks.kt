package org.anii.app

import org.json.JSONObject

/** Choice keys are UI persistence details; wire sentinels stay inside this module. */
sealed class Assignment(val choice: Int) : java.io.Serializable {
    data object NoOne : Assignment(0)
    data object Everyone : Assignment(-1)
    data class Person(val id: Int) : Assignment(id) { init { require(id > 0) } }
    fun label(people: List<PersonName>): String = when (this) {
        NoOne -> "No one"
        Everyone -> "Everyone"
        is Person -> people.find { it.id == id }?.name ?: "Unknown user"
    }
    companion object {
        fun fromChoice(choice: Int): Assignment = when (choice) { 0 -> NoOne; -1 -> Everyone; else -> Person(choice) }
        fun choices(people: List<PersonName>): List<Pair<Int, String>> =
            listOf(NoOne.choice to "No one") + people.map { it.id to it.name } + (Everyone.choice to "Everyone")
    }
}
data class PersonName(val id: Int, val name: String)
data class Schedule(val startDate: String, val assignment: Assignment) : java.io.Serializable
fun scheduleBase(date: String, choice: Int, version: Int) = date + "/" + (choice.takeIf { it > 0 }?.toString() ?: "") + "/" + version
data class Task(
    val id: Int, val title: String, val completed: Boolean = false, val queued: Boolean = false,
    val section: String = "", val projects: Set<Int> = emptySet(), val details: String = "",
    val duration: String = "", val dueDate: String = "", val effortMinutes: Int? = null,
    val leadTimeDays: Int = 0, val schedule: Schedule? = null, val assigneeName: String = "",
    val creatorId: Int? = null, val blocked: Boolean = false, val otherQueueOwner: String = "", val pending: Boolean = false, val publicId: String = "", val moveVersion: Int? = null, val scheduleVersion: Int = 0, val stateVersion: Int = 0,
    val projectNames: List<String> = emptyList()
) : java.io.Serializable {
    constructor(raw: JSONObject) : this(
        id = raw.getInt("id"), title = raw.text("title"), completed = raw.text("state") == "completed",
        queued = raw.optBoolean("queued"), section = raw.text("section"), projects = raw.ids("project_ids"),
        projectNames = raw.optJSONArray("project_names")?.let { names ->
            List(names.length()) { names.getString(it) }
        }.orEmpty(),
        details = raw.text("details"), duration = raw.text("duration_bucket"), dueDate = raw.text("due_at"),
        effortMinutes = if (raw.isNull("remaining_effort_minutes")) null else raw.getInt("remaining_effort_minutes"),
        leadTimeDays = raw.optInt("lead_time_days"), schedule = raw.text("start_date").takeIf { it.isNotBlank() }?.let {
            Schedule(it, if (raw.isNull("assignee_id")) Assignment.Everyone else Assignment.Person(raw.getInt("assignee_id")))
        }, assigneeName = raw.text("assignee_name"), creatorId = if (raw.isNull("creator_id")) null else raw.getInt("creator_id"), blocked = raw.optInt("blocked") > 0,
        otherQueueOwner = raw.text("otherQueueOwner"), pending = raw.optBoolean("pending"), publicId = raw.text("key"),
        scheduleVersion = raw.optInt("scheduleVersion"), stateVersion = raw.optInt("stateVersion"),
        moveVersion = if (raw.isNull("moveVersion")) null else raw.getInt("moveVersion")
    )
    // Backlog searches literally. Completed trims the query. A match must
    // stay within one field, as in the local planner and the web search.
    fun matchesSearch(query: String, history: Boolean): Boolean {
        val term = (if (history) query.trim() else query).lowercase()
        return term.isEmpty() || title.lowercase().contains(term) || details.lowercase().contains(term)
    }
    val editorKey get() = publicId.ifEmpty { id.toString() }
    val scheduleBase get() = scheduleBase(startDate, assignment.choice, scheduleVersion)
    val startDate get() = schedule?.startDate ?: ""
    val assignment get() = schedule?.assignment ?: Assignment.NoOne
    val effortHours get() = effortMinutes?.let { (it / 60.0).toString() } ?: ""
}
// The calendar picker matches every word, in any order, including Project labels.
fun List<Task>.calendarMatches(search: String): List<Task> {
    val terms = search.lowercase().split(Regex("[\\s\\p{Z}]+")).filter { it.isNotEmpty() }
    if (terms.isEmpty()) return this
    return filter { task ->
        val text = task.title.lowercase() + " " + task.projectNames.joinToString(" ").lowercase()
        terms.all { text.contains(it) }
    }
}

data class TaskDependency(val taskId: Int, val title: String)
data class TaskHistoryEvent(val name: String, val createdAt: String)
data class TaskDetails(val prerequisites: List<TaskDependency>, val history: List<TaskHistoryEvent>) {
    constructor(raw: JSONObject?) : this(
        raw?.rows("prerequisites")?.map { TaskDependency(it.getInt("prerequisite_task_id"), it.text("title")) } ?: emptyList(),
        raw?.rows("history")?.map { TaskHistoryEvent(it.text("event_type"), it.text("created_at")) } ?: emptyList()
    )
}
data class TaskEdit(val title: String, val details: String, val duration: String, val dueDate: String, val effortHours: String, val leadTimeDays: String)
sealed class TaskLocation {
    data object Now : TaskLocation()
    data object Backlog : TaskLocation()
    data class Project(val id: Int) : TaskLocation()
}

// A redirect may replace the screen while the creation dialog is open.
// Save the intent alongside the title, including across activity recreation.
data class CreationDraft(
    val screen: String, val plan: String?, val profile: Int, val projectId: Int?,
    val projectKey: String?, val text: String
) : java.io.Serializable {
    companion object {
        fun open(snapshot: Snapshot, screen: String, text: String = ""): CreationDraft {
            val project = snapshot.data.optJSONObject("project")
            return CreationDraft(screen, snapshot.planId, snapshot.profileId, project?.optInt("id"),
                project?.text("key")?.ifBlank { null }, text)
        }
    }
    fun destination(id: Int?, key: String?, state: String?): TaskLocation {
        if (screen == "now") return TaskLocation.Now
        if (screen == "project" && id != null && state == "active" &&
            (if (projectKey != null) key == projectKey else id == projectId)) return TaskLocation.Project(id)
        return TaskLocation.Backlog
    }
}

/** Only transport adapters see action names, routes and fields. */
data class TaskRequest(val view: String, val action: String, val fields: Map<String, String>, val query: String = "")
fun interface TaskTransport { fun submit(request: TaskRequest, done: () -> Unit) }
class TaskChange private constructor(private val request: TaskRequest) {
    fun send(transport: TaskTransport, done: () -> Unit = {}) = transport.submit(request, done)
    companion object {
        private fun editAction(name: String, vararg fields: Pair<String, String>) = TaskChange(TaskRequest("backlog", name, mapOf(*fields)))
        fun edit(id: Int, value: TaskEdit, original: String? = null): TaskChange {
            val fields = mapOf("id" to "$id", "title" to value.title, "details" to value.details,
            "duration" to value.duration, "dueAt" to value.dueDate, "remainingHours" to value.effortHours, "leadTimeDays" to value.leadTimeDays.ifBlank { "0" })
            return TaskChange(TaskRequest("backlog","edit", if (original == null) fields else fields + ("editBase" to original)))
        }
        fun assign(id: Int, assignment: Assignment, startDate: String? = null, original: String? = null): TaskChange {
            val person = when (assignment) { Assignment.NoOne -> "none"; Assignment.Everyone -> "everyone"; is Assignment.Person -> assignment.id.toString() }
            val fields = mapOf("taskId" to "$id", "assigneeId" to person) + (startDate?.takeUnless { assignment == Assignment.NoOne }?.let { mapOf("startDate" to it) } ?: emptyMap())
            return TaskChange(TaskRequest("backlog", "schedule", fields + (original?.let { mapOf("scheduleBase" to it) } ?: emptyMap())))
        }
        fun unschedule(id: Int, original: String? = null) = TaskChange(TaskRequest("calendar", "unschedule", mapOf("taskId" to "$id") + (original?.let { mapOf("scheduleBase" to it) } ?: emptyMap())))
        fun queue(id: Int, queued: Boolean) = editAction("plan", "taskId" to "$id", "planned" to "$queued")
        fun complete(task: Task) = editAction("state", "id" to task.id.toString(),
            "stateVersion" to task.stateVersion.toString(), "state" to if (task.completed) "open" else "completed")
        fun delete(task: Task) = editAction("deleteTask", "id" to task.id.toString(), "stateVersion" to task.stateVersion.toString())
        fun project(id: Int, projectId: Int, included: Boolean) = editAction(if (included) "addProject" else "removeProject", "taskId" to "$id", "projectId" to "$projectId")
        fun dependency(id: Int, prerequisite: Int, included: Boolean) = editAction(if (included) "dependency" else "removeDependency", "taskId" to "$id", "prerequisiteId" to "$prerequisite")
        fun create(title: String, location: TaskLocation): TaskChange = when (location) {
            TaskLocation.Now -> TaskChange(TaskRequest("now", "quickAdd", mapOf("title" to title)))
            TaskLocation.Backlog -> editAction("create", "title" to title)
            is TaskLocation.Project -> TaskChange(TaskRequest("project", "create", mapOf("title" to title), "id=${location.id}"))
        }
        private fun moveFields(task: Task) =
            task.moveVersion?.let { mapOf("moveVersion" to it.toString()) } ?: emptyMap()
        fun focus(task: Task, focused: Boolean) = TaskChange(TaskRequest("now", "move", moveFields(task) +
            mapOf("id" to task.id.toString(), "section" to if (focused) "focus" else "also", "position" to "0")))
        /** Visible neighbors preserve filtered-out tasks when moving in Backlog or Project. */
        fun move(task: Task, visible: List<Task>, location: TaskLocation, delta: Int): TaskChange? {
            require(delta == -1 || delta == 1)
            val group = visible.filter { !it.completed && when (location) {
                TaskLocation.Now -> it.section == task.section
                TaskLocation.Backlog -> it.queued == task.queued
                is TaskLocation.Project -> true
            } }
            val index = group.indexOfFirst { it.id == task.id }
            if (index < 0 || index + delta !in group.indices) return null
            val fields = moveFields(task) + mapOf(
                "anchorId" to group[index + delta].id.toString(), "edge" to if (delta < 0) "before" else "after")
            val list = fields + ("taskId" to task.id.toString())
            return when (location) {
                TaskLocation.Now -> TaskChange(TaskRequest("now", "move", fields +
                    mapOf("id" to task.id.toString(), "section" to task.section, "position" to (index + delta).toString())))
                is TaskLocation.Project -> TaskChange(TaskRequest("project", "move", list, "id=${location.id}"))
                TaskLocation.Backlog -> TaskChange(TaskRequest("backlog", "move", list + ("group" to if (task.queued) "queued" else "unqueued")))
            }
        }
    }
}
