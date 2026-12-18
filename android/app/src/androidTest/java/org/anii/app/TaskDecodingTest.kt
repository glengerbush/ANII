package org.anii.app

import androidx.test.ext.junit.runners.AndroidJUnit4
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class TaskDecodingTest {
    @Test fun calendarCandidatesIncludeEveryProjectLabel() {
        val calendar = Snapshot(JSONObject("""{"activeProfile":{"id":1,"name":"A"},"currentDate":"2026-12-17",
            "data":{"searchTasks":[{"id":1,"title":"Buy rice","project_names":["House","Errands"]},
            {"id":2,"title":"Buy tea"}]}}"""))
        assertEquals(1, calendar.calendarCandidates.calendarMatches("errands rice house").single().id)
        assertEquals(2, calendar.calendarCandidates.calendarMatches("tea").single().id)
    }
    @Test fun planChoiceRetainsReviewedSettings() {
        val check = PlanCheck(JSONObject("""{"origin":{"planId":"server/plan","profileId":1,
            "actorKey":"a","planDate":"2026-12-17","planRevision":9,"settingsKey":"reviewed",
            "tasks":{"7":{"id":7,"taskKey":"t","taskRevision":3}}}}"""))
        assertEquals("reviewed", check.choice(7, "Move")["settingsKey"])
    }

    @Test fun renewedReviewOnlyReplacesTheMatchingPendingPreview() {
        val previous = Snapshot(JSONObject("""{"currentDate":"2026-12-17","activeProfile":{"id":1,"name":"A"},
            "data":{"messages":[{"proposal_id":2,"status":"pending","payload":"old"},
            {"proposal_id":3,"status":"accepted","payload":"keep"}]}}"""))
        val revised = previous.revisedProposal(ProposalReviewRequired(2, """{"reviewToken":"new"}""", "Review again"))
        assertEquals("old", previous.data.rows("messages").first().text("payload"))
        assertEquals("new", JSONObject(revised.data.rows("messages").first().text("payload")).text("reviewToken"))
        assertSame(revised, revised.revisedProposal(ProposalReviewRequired(3, "wrong", "Review again")))
        assertEquals("keep", revised.data.rows("messages").last().text("payload"))
    }

    @Test fun taskDecodingPreservesEveryoneNoOneAndOptionalFields() {
        val raw = JSONObject("""{"id":7,"title":"Paint","state":"open","start_date":null,"assignee_id":null,"creator_id":null,"remaining_effort_minutes":null,"project_ids":[],"blocked":0}""")
        val unassigned = Task(raw)
        assertEquals(Assignment.NoOne, unassigned.assignment)
        assertNull(unassigned.schedule)
        assertNull(unassigned.creatorId)
        assertEquals("", unassigned.effortHours)
        raw.put("start_date", "2026-11-23")
        assertEquals(Assignment.Everyone, Task(raw).assignment)
        raw.put("assignee_id", 3).put("remaining_effort_minutes", 75).put("creator_id", 2).put("queued", true).put("blocked", 1)
        val assigned = Task(raw)
        assertEquals(Assignment.Person(3), assigned.assignment)
        assertEquals("2026-11-23", assigned.startDate)
        assertEquals("1.25", assigned.effortHours)
        assertEquals(2, assigned.creatorId)
        assertTrue(assigned.queued)
        assertTrue(assigned.blocked)
    }
}
