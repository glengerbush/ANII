package org.anii.app

import org.junit.Assert.*
import org.junit.Test

class TasksTest {
    private fun request(change: TaskChange): TaskRequest {
        var sent: TaskRequest? = null
        var completed = false
        change.send(TaskTransport { value, done -> sent = value; done() }) { completed = true }
        assertTrue(completed)
        return requireNotNull(sent)
    }
    @Test fun editorSelectionSurvivesSerializationIncludingItsOriginalSchedule() {
        val task = Task(1, "First", publicId = "public", schedule = Schedule("2026-12-17", Assignment.Person(3)),
            scheduleVersion = 8, moveVersion = 6)
        val bytes = java.io.ByteArrayOutputStream()
        java.io.ObjectOutputStream(bytes).use { it.writeObject(task) }
        val restored = java.io.ObjectInputStream(bytes.toByteArray().inputStream()).use { it.readObject() as Task }
        assertEquals(task, restored)
        assertEquals("2026-12-17/3/8", restored.scheduleBase)
        assertFalse(request(TaskChange.assign(task.id, Assignment.NoOne, task.startDate)).fields.containsKey("startDate"))
        for (location in listOf(TaskLocation.Project(2),TaskLocation.Backlog)) {
            val moving = TaskChange.move(restored, listOf(restored, Task(2,"Second")), location, 1)
            assertEquals("6",request(requireNotNull(moving)).fields["moveVersion"])
        }
    }
    @Test fun restoredPlanAndReusedProfileCannotInheritChecksOrDrafts() {
        val current = PlanOrigin("server/plan","profile",1,"2026-12-17",9)
        for (other in listOf(current.copy(plan = "server/restored"),current.copy(actor = "replacement"),
            current.copy(profile = 2),current.copy(day = "2026-12-18"),current.copy(revision = 10))) {
            assertNotEquals(current.fields(),other.fields())
        }
        assertNotEquals(captureOwner("url",current.plan,current.actor),captureOwner("url","server/restored",current.actor))
        assertNotEquals(captureOwner("url",current.plan,current.actor),captureOwner("url",current.plan,"replacement"))
        assertTrue(captureOwner("url","","").isEmpty())
    }
    @Test fun projectDraftKeepsItsKindWhenTheScreenRedirects() {
        val draft = CreationDraft("project", "plan", 1, 42, "picnic", "Bring tea")
        assertEquals(TaskLocation.Project(17), draft.destination(17, "picnic", "active"))
        for (target in listOf(draft.destination(null, null, null), draft.destination(42, "other", "active"),
            draft.destination(42, "picnic", "archived"))) {
            val save = request(TaskChange.create(draft.text, target))
            assertEquals("backlog", save.view)
            assertEquals("Bring tea", save.fields["title"])
        }
    }
    @Test fun scheduleChangesCarryTheOriginalDateAndOwner() {
        val task = Task(1, "Ship", schedule = Schedule("2026-12-17", Assignment.Person(3)), scheduleVersion = 7)
        val edit = request(TaskChange.assign(task.id, Assignment.Everyone, "2026-12-18", task.scheduleBase))
        assertEquals("2026-12-17/3/7", edit.fields["scheduleBase"])
        assertEquals("2026-12-17/3/7", request(TaskChange.unschedule(task.id, task.scheduleBase)).fields["scheduleBase"])
    }
    @Test fun assignmentsDistinguishNoOneEveryoneAndAProfile() {
        val none = request(TaskChange.assign(7, Assignment.NoOne))
        assertEquals("none", none.fields["assigneeId"])
        assertFalse(none.fields.containsKey("startDate"))
        assertEquals("schedule", none.action)
        assertEquals("backlog", none.view)
        assertEquals("everyone", request(TaskChange.assign(7, Assignment.Everyone)).fields["assigneeId"])
        val dated = request(TaskChange.assign(7, Assignment.Person(3), "2026-11-23"))
        assertEquals(mapOf("taskId" to "7", "assigneeId" to "3", "startDate" to "2026-11-23"), dated.fields)
        assertEquals(Assignment.Person(3), Assignment.fromChoice(Assignment.Person(3).choice))
        assertEquals("No one", Assignment.NoOne.label(emptyList()))
        assertEquals("Pat", Assignment.Person(3).label(listOf(PersonName(3, "Pat"))))
    }
    @Test fun queueAndCompletionUseSharedTaskActionsFromAnyScreen() {
        assertEquals(mapOf("taskId" to "4", "planned" to "false"), request(TaskChange.queue(4, false)).fields)
        val shown = Task(4, "Test", stateVersion = 2)
        val complete = request(TaskChange.complete(shown))
        assertEquals("backlog", complete.view)
        assertEquals(mapOf("id" to "4", "state" to "completed", "stateVersion" to "2"), complete.fields)
        assertEquals("2", request(TaskChange.delete(shown)).fields["stateVersion"])
        assertEquals("open", request(TaskChange.complete(shown.copy(completed = true))).fields["state"])
        assertEquals("unschedule", request(TaskChange.unschedule(4)).action)
    }
    @Test fun calendarSearchUsesAllTermsAcrossTitleAndProjectNames() {
        val rice = Task(1, "Buy rice", projectNames = listOf("House", "Errands"))
        val tasks = listOf(rice, Task(2, "Buy tea", details = "Rice", projectNames = listOf("House")))
        assertEquals(listOf(rice), tasks.calendarMatches(" HOUSE   rice errands "))
        assertEquals(listOf(rice), tasks.calendarMatches("rice buy"))
        assertTrue(tasks.calendarMatches("tea errands").isEmpty())
        assertEquals(tasks, tasks.calendarMatches("  "))
    }
    @Test fun choreSearchTrimsAndIncludesNotes() {
        assertTrue(matchesChoreSearch("Bins", "Move to curb", "  CURB "))
        assertTrue(matchesChoreSearch("Bins", "Move to curb", "bins move"))
        assertFalse(matchesChoreSearch("Bins", "Move to curb", "curb move"))
        assertTrue(matchesChoreSearch("Bins", "", "  "))
    }
    @Test fun taskSearchMatchesEachFieldAndTrimsOnlyInHistory() {
        val task = Task(1, "paint", details = "blue Été 99%")
        assertFalse(task.matchesSearch("paint blue", history = false))
        assertFalse(task.matchesSearch("paint ", history = false))
        assertTrue(task.matchesSearch(" paint ", history = true))
        assertTrue(task.matchesSearch("ÉTÉ", history = false))
        assertTrue(task.matchesSearch("%", history = false))
        assertFalse(task.matchesSearch("_", history = false))
    }
    @Test fun orderingUsesPositionsForNowAndVisibleAnchorsForBacklogAndProjects() {
        val a = Task(1, "A", queued = true, section = "focus")
        val b = Task(2, "B", queued = true, section = "also", moveVersion = 6)
        val c = Task(3, "C", queued = true, section = "also")
        val hidden = Task(4, "Not queued")
        val visible = listOf(a, b, c, hidden)
        val now = request(requireNotNull(TaskChange.move(b, visible, TaskLocation.Now, 1)))
        assertEquals("now", now.view)
        assertEquals(mapOf("id" to "2", "section" to "also", "position" to "1",
            "moveVersion" to "6", "anchorId" to "3", "edge" to "after"), now.fields)
        assertEquals("6", request(TaskChange.focus(b, true)).fields["moveVersion"])
        assertNull(TaskChange.move(c, visible, TaskLocation.Now, 1))
        val backlog = request(requireNotNull(TaskChange.move(c, visible, TaskLocation.Backlog, -1)))
        assertEquals(mapOf("taskId" to "3", "anchorId" to "2", "edge" to "before", "group" to "queued"), backlog.fields)
        assertNull(TaskChange.move(c, visible, TaskLocation.Backlog, 1))
        val project = request(requireNotNull(TaskChange.move(c, visible, TaskLocation.Project(8), 1)))
        assertEquals("project", project.view)
        assertEquals("id=8", project.query)
        assertEquals(mapOf("taskId" to "3", "anchorId" to "4", "edge" to "after"), project.fields)
    }
    @Test fun creationAndEditingPreserveTheirDestinationAndUnits() {
        assertEquals("quickAdd", request(TaskChange.create("Now", TaskLocation.Now)).action)
        assertEquals("backlog", request(TaskChange.create("Later", TaskLocation.Backlog)).view)
        val project = request(TaskChange.create("Project work", TaskLocation.Project(9)))
        assertEquals("id=9", project.query)
        assertEquals("project", project.view)
        val edit = request(TaskChange.edit(8, TaskEdit("Title", "Notes", "30m", "", "1.25", "")))
        assertEquals("1.25", edit.fields["remainingHours"])
        assertEquals("0", edit.fields["leadTimeDays"])
        assertEquals("Notes", edit.fields["details"])
        assertEquals("1.25", Task(1, "Effort", effortMinutes = 75).effortHours)
    }
    @Test fun failedTransportDoesNotAcknowledgeChanges() {
        var acknowledged = false
        try {
            TaskChange.delete(Task(2,"Test")).send(TaskTransport { _, _ -> throw IllegalStateException("offline") }) { acknowledged = true }
            fail("Expected transport failure")
        } catch (_: IllegalStateException) { assertFalse(acknowledged) }
    }
}
