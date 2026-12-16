"use server";

import {
  getLeaveInsights,
  type LeaveInsightsInput,
  type LeaveInsightsOutput,
} from "@/ai/flows/leave-insights";
import { generateLeaveStatusEmail } from "@/lib/email";
import { db, getAppUser, getHolidays, getLeaveBalances, getFallbackUserId } from "@/lib/data";
import { parseLocalDate } from "@/lib/utils";
import { getAuthenticatedUserId } from "@/lib/auth";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import {
  differenceInDays,
  format,
  eachDayOfInterval,
  isSameDay,
} from "date-fns";
import { unstable_noStore as noStore } from "next/cache";
import nodemailer from "nodemailer";
const enableAIFeatures = process.env.NEXT_PUBLIC_ENABLE_AI_FEATURES === "true";

// Email sending function
async function sendEmail(
  to: string,
  subject: string,
  body: string,
  attachments?: { filename: string; content: string; contentType: string }[],
) {
  const { GMAIL_USER, GMAIL_APP_PASSWORD, EMAIL_CC } = process.env;

  if (!GMAIL_USER || !GMAIL_APP_PASSWORD) {
    console.error("Gmail credentials are not set. Cannot send email.");
    return;
  }

  const transporter = nodemailer.createTransport({
    service: "gmail",
    auth: {
      user: GMAIL_USER,
      pass: GMAIL_APP_PASSWORD,
    },
  });

  try {
    await transporter.sendMail({
      from: GMAIL_USER,
      to: to,
      cc: EMAIL_CC,
      replyTo: EMAIL_CC,
      subject,
      html: body,
      attachments: attachments,
    });
    console.log(`Email sent to ${to}`);
  } catch (error) {
    console.error(`Failed to send email to ${to}:`, error);
  }
}

export async function getLeaveInsightsAction(
  input: LeaveInsightsInput,
): Promise<{ success: boolean; data?: LeaveInsightsOutput; error?: string }> {
  try {
    if (!enableAIFeatures) {
      return { success: false, error: "AI features are disabled." };
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));

    const insights = await getLeaveInsights(input);
    return { success: true, data: insights };
  } catch (error) {
    console.error("Error getting AI insights:", error);
    const errorMessage =
      error instanceof Error ? error.message : "An unexpected error occurred.";
    return {
      success: false,
      error: `Failed to get AI insights. ${errorMessage}`,
    };
  }
}

// --- GENERIC FORM ACTION STATE ---
export type FormState = {
  message: string;
  errors?: Record<string, string[] | undefined>;
  success: boolean;
};

// --- LEAVE REQUEST ACTIONS ---

const LeaveRequestSchema = z.object({
  leaveTypeId: z.string().uuid("Please select a valid leave type."),
  dates: z.object({
    from: z
      .string()
      .refine((val) => !isNaN(Date.parse(val)), "Invalid start date."),
    to: z
      .string()
      .refine((val) => !isNaN(Date.parse(val)), "Invalid end date."),
  }),
  reason: z.string().optional(),
  isFirstDayHalf: z.preprocess(
    (val) => val === "on" || val === "true",
    z.boolean(),
  ),
  isLastDayHalf: z.preprocess(
    (val) => val === "on" || val === "true",
    z.boolean(),
  ),
});

export async function createLeaveRequestAction(
  prevState: FormState,
  formData: FormData,
): Promise<FormState> {
  let userId: string | null = null;
  try {
    userId = await getAuthenticatedUserId();
  } catch {
    // ignore
  }
  if (!userId) {
    userId = await getFallbackUserId();
  }

  const user = await getAppUser(userId);
  if (!user || !user.managerId) {
    return {
      success: false,
      message:
        "Configuration Error: Your profile is incomplete or you have no manager assigned. Please contact HR.",
    };
  }
  const validatedFields = LeaveRequestSchema.safeParse({
    leaveTypeId: formData.get("leaveTypeId"),
    dates: {
      from: formData.get("dates.from"),
      to: formData.get("dates.to"),
    },
    reason: formData.get("reason"),
    isFirstDayHalf: formData.get("isFirstDayHalf"),
    isLastDayHalf: formData.get("isLastDayHalf"),
  });

  if (!validatedFields.success) {
    return {
      success: false,
      message: "Failed to create request.",
      errors: validatedFields.error.flatten().fieldErrors,
    };
  }

  const { leaveTypeId, dates, reason, isFirstDayHalf, isLastDayHalf } =
    validatedFields.data;
  const finalReason = reason || "";
  const startDate = parseLocalDate(dates.from);
  const endDate = parseLocalDate(dates.to);
  const startDateStr = format(startDate, "yyyy-MM-dd");
  const endDateStr = format(endDate, "yyyy-MM-dd");

  // Calculate total days including half-day options
  let days = differenceInDays(endDate, startDate) + 1;
  if (isFirstDayHalf) days -= 0.5;
  // Only deduct for last day if it's a different day than the first, or if we want to support two halves
  if (isLastDayHalf && startDate.getTime() !== endDate.getTime()) days -= 0.5;

  try {
    if (!db) {
      return { success: false, message: "Database not configured." };
    }

    // Holiday validation
    const holidays = await getHolidays(startDate.getFullYear());
    const holidayDates = holidays.map((h) => parseLocalDate(h.date));
    const requestedDates = eachDayOfInterval({
      start: startDate,
      end: endDate,
    });

    for (const reqDate of requestedDates) {
      const isHoliday = holidayDates.some((holDate) =>
        isSameDay(reqDate, holDate),
      );
      if (isHoliday) {
        const holiday = holidays.find((h) => isSameDay(reqDate, parseLocalDate(h.date)));
        return {
          success: false,
          message: `Your request includes a company holiday (${format(
            reqDate,
            "MMM dd",
          )}: ${holiday?.name}). Please select different dates.`,
        };
      }
    }

    await db.query(
      `INSERT INTO leave_requests (employee_id, leave_type_id, start_date, end_date, days, reason, status, manager_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        userId,
        leaveTypeId,
        startDateStr,
        endDateStr,
        days,
        finalReason,
        "Pending",
        user.managerId,
      ],
    );

    const manager = await getAppUser(user.managerId);
    const leaveTypeResult = await db.query(
      "SELECT name FROM leave_types WHERE id = $1",
      [leaveTypeId],
    );
    const leaveType = leaveTypeResult.rows[0];

    if (manager && manager.email && leaveType) {
      const leaveBalance = await getLeaveBalances(userId);
      const filterLeaveBalance = leaveBalance?.filter(
        (x) => x.leaveType === leaveType.name,
      );
      const leaveBalanceCount =
        filterLeaveBalance?.length > 0 ? filterLeaveBalance[0]?.balance : 0;

      generateLeaveStatusEmail({
        recipientName: manager.name,
        recipientRole: "manager",
        employeeName: user.name,
        leaveType: leaveType.name,
        startDate: startDateStr,
        endDate: endDateStr,
        status: "Pending",
        leaveBalanceCount: leaveBalanceCount.toString(),
      })
        .then((emailContent) => {
          sendEmail(manager.email!, emailContent.subject, emailContent.body);
        })
        .catch((error) => {
          console.error("Failed to generate or send email:", error);
        });
    }

    revalidatePath("/dashboard");
    revalidatePath("/dashboard/manager");
    return { success: true, message: "Leave request submitted successfully." };
  } catch (error) {
    console.error("Database Error:", error);
    return {
      success: false,
      message: "Database Error: Failed to submit leave request.",
    };
  }
}

export async function withdrawLeaveRequestAction(
  requestId: string,
): Promise<{ success: boolean; message: string }> {
  let userId: string | null = null;
  try {
    userId = await getAuthenticatedUserId();
  } catch {
    // ignore
  }
  if (!userId) {
    userId = await getFallbackUserId();
  }

  try {
    if (!db) {
      return { success: false, message: "Database not configured." };
    }

    const requestQuery = await db.query(
      `SELECT employee_id, status FROM leave_requests WHERE id = $1`,
      [requestId],
    );

    if (requestQuery.rows.length === 0) {
      return { success: false, message: "Error: Request not found." };
    }

    const request = requestQuery.rows[0];

    if (request.employee_id !== userId) {
      return {
        success: false,
        message:
          "Authorization Error: You can only withdraw your own requests.",
      };
    }

    if (request.status !== "Pending") {
      return {
        success: false,
        message: `Error: Cannot withdraw a request with '${request.status}' status.`,
      };
    }

    await db.query("DELETE FROM leave_requests WHERE id = $1", [requestId]);

    revalidatePath("/dashboard");
    revalidatePath("/dashboard/manager");

    return { success: true, message: "Leave request withdrawn successfully." };
  } catch (error) {
    console.error("Database Error:", error);
    return {
      success: false,
      message: "Database Error: Failed to withdraw leave request.",
    };
  }
}

export async function runCarryForwardLogicForUser(userId: string) {
  noStore();
  if (!db) {
    console.warn("Database not configured, skipping carry forward logic.");
    return;
  }

  const currentYear = new Date().getFullYear();
  const previousYear = currentYear - 1;

  const { ensureLeaveBalanceYearSchema } = await import("@/lib/data");
  await ensureLeaveBalanceYearSchema();
  const client = await db.connect();
  let totalCarryForwarded = 0;
  let employeesWithCarryForward = 0;
  const carryForwardByType = new Map<string, number>();
  try {
    await client.query("BEGIN");

    // Process every employee once per year so a single dashboard visit can
    // complete the rollover for the whole organization.
    const employeesRes = await client.query(
      `SELECT id FROM employees
       WHERE COALESCE(last_carry_forward_year, 0) < $1
       ORDER BY id
       FOR UPDATE`,
      [currentYear],
    );

    for (const employee of employeesRes.rows) {
      let employeeCarryForwarded = 0;
      const balancesRes = await client.query(
        `SELECT
           lt.id AS leave_type_id,
           lt.name AS leave_type_name,
           previous_balance.balance AS prior_allocated,
           COALESCE(previous_used.days, 0) AS prior_used,
           current_balance.balance AS current_allocated,
           COALESCE(lp.days_allowed, 0) AS current_policy_allocation,
           CASE
             WHEN LOWER(BTRIM(lt.name)) = 'casual leave'
               THEN LEAST(COALESCE(cfp.max_days, 5), 5)
             ELSE cfp.max_days
           END AS max_carry_days
         FROM leave_types lt
         LEFT JOIN leave_policies lp
           ON lp.leave_type_id = lt.id AND lp.role_id = (
             SELECT role_id FROM employees WHERE id = $1
           )
         LEFT JOIN carry_forward_policies cfp ON cfp.leave_type_id = lt.id
         LEFT JOIN LATERAL (
           SELECT balance FROM leave_balances
           WHERE employee_id = $1 AND leave_type_id = lt.id AND year = $2
           LIMIT 1
         ) previous_balance ON TRUE
         LEFT JOIN LATERAL (
           SELECT balance FROM leave_balances
           WHERE employee_id = $1 AND leave_type_id = lt.id AND year = $3
           LIMIT 1
         ) current_balance ON TRUE
         LEFT JOIN LATERAL (
           SELECT SUM(days) AS days FROM leave_requests
           WHERE employee_id = $1 AND leave_type_id = lt.id
             AND status = 'Approved'
             AND EXTRACT(YEAR FROM start_date) = $2
         ) previous_used ON TRUE
         WHERE LOWER(BTRIM(lt.name)) = 'casual leave' OR cfp.leave_type_id IS NOT NULL`,
        [employee.id, previousYear, currentYear],
      );

      for (const row of balancesRes.rows) {
        if (row.prior_allocated === null || row.prior_allocated === undefined) {
          continue;
        }
        const priorRemaining = Math.max(
          0,
          Number(row.prior_allocated || 0) - Number(row.prior_used || 0),
        );
        const carryLimit = Math.max(0, Number(row.max_carry_days || 0));
        const carryAmount = Math.min(priorRemaining, carryLimit);
        if (carryAmount <= 0) continue;

        employeeCarryForwarded += carryAmount;
        totalCarryForwarded += carryAmount;
        carryForwardByType.set(
          row.leave_type_name,
          (carryForwardByType.get(row.leave_type_name) || 0) + carryAmount,
        );

        if (row.current_allocated !== null && row.current_allocated !== undefined) {
          await client.query(
            `UPDATE leave_balances SET balance = balance + $1
             WHERE employee_id = $2 AND leave_type_id = $3 AND year = $4`,
            [carryAmount, employee.id, row.leave_type_id, currentYear],
          );
        } else {
          await client.query(
            `INSERT INTO leave_balances (employee_id, leave_type_id, balance, year)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (employee_id, leave_type_id, year) DO NOTHING`,
            [
              employee.id,
              row.leave_type_id,
              Number(row.current_policy_allocation || 0) + carryAmount,
              currentYear,
            ],
          );
        }
      }

      await client.query(
        "UPDATE employees SET last_carry_forward_year = $1 WHERE id = $2",
        [currentYear, employee.id],
      );
      if (employeeCarryForwarded > 0) employeesWithCarryForward += 1;
    }

    await client.query("COMMIT");
    revalidatePath("/dashboard");
    revalidatePath("/dashboard/admin");
    revalidatePath("/dashboard/manager");

    if (totalCarryForwarded > 0) {
      try {
        const recipients = await db.query(
          `SELECT DISTINCT e.name, e.email
           FROM employees e
           JOIN roles r ON r.id = e.role_id
           WHERE LOWER(BTRIM(r.name)) IN ('administrator', 'manager')
             AND e.email IS NOT NULL AND BTRIM(e.email) <> ''`,
        );
        const typeSummary = Array.from(carryForwardByType.entries())
          .map(([leaveType, days]) => `<li>${leaveType}: ${days.toFixed(2)} days</li>`)
          .join("");
        const emailBody = `<p>Annual leave carry-forward from ${previousYear} to ${currentYear} has completed.</p><p>${employeesWithCarryForward} employee(s) received a total of ${totalCarryForwarded.toFixed(2)} carried-forward days.</p><ul>${typeSummary}</ul>`;

        await Promise.allSettled(
          recipients.rows.map((recipient: { email: string }) =>
            sendEmail(
              recipient.email,
              `Leave Carry-Forward Completed for ${currentYear}`,
              emailBody,
            ),
          ),
        );
      } catch (notificationError) {
        console.error("Carry-forward completed, but admin/manager notifications failed:", notificationError);
      }
    }
  } catch (error) {
    await client.query("ROLLBACK");
    console.error(
      `Failed to run carry forward logic for user ${userId}:`,
      error,
    );
  } finally {
    client.release();
  }
}

type CalendarInviteResult = {
  success: boolean;
  message: string;
};

export async function sendCalendarInviteAction(input: {
  recipientEmail: string;
  icsContent: string;
  summary: string;
}): Promise<CalendarInviteResult> {
  try {
    await sendEmail(
      input.recipientEmail,
      input.summary,
      "You have been invited to an event. Please see the attached calendar file.",
      [
        {
          filename: "invite.ics",
          content: input.icsContent,
          contentType: "text/calendar",
        },
      ],
    );
    return { success: true, message: "Calendar invite sent successfully." };
  } catch (error) {
    console.error("Error sending calendar invite:", error);
    const errorMessage =
      error instanceof Error ? error.message : "An unexpected error occurred.";
    return {
      success: false,
      message: `Failed to send invite: ${errorMessage}`,
    };
  }
}

export async function getYearlyLeaveBalancesAction(options?: {
  year?: number;
  employeeId?: string;
  managerId?: string;
}) {
  const { getYearlyLeaveBalances } = await import("@/lib/data");
  return getYearlyLeaveBalances(options);
}

export async function recordPunchInAction(input: {
  lat: number;
  lng: number;
  photo: string;
  distanceMeters: number;
}): Promise<{ success: boolean; message: string }> {
  try {
    let userId = await getAuthenticatedUserId();
    if (!userId) {
      userId = await getFallbackUserId();
    }
    if (!userId) {
      return { success: false, message: "User is not authenticated." };
    }

    const { savePunchInRecord } = await import("@/lib/data");
    await savePunchInRecord({
      employeeId: userId,
      lat: input.lat,
      lng: input.lng,
      photo: input.photo,
      distanceMeters: input.distanceMeters,
    });

    revalidatePath("/dashboard");
    revalidatePath("/dashboard/admin/reports");
    return { success: true, message: "Punched in successfully!" };
  } catch (error) {
    console.error("Error in recordPunchInAction:", error);
    return {
      success: false,
      message: error instanceof Error ? error.message : "Failed to record punch in.",
    };
  }
}

export async function recordPunchOutAction(): Promise<{ success: boolean; message: string }> {
  try {
    let userId = await getAuthenticatedUserId();
    if (!userId) {
      userId = await getFallbackUserId();
    }
    if (!userId) {
      return { success: false, message: "User is not authenticated." };
    }

    const { savePunchOutRecord } = await import("@/lib/data");
    await savePunchOutRecord(userId);

    revalidatePath("/dashboard");
    revalidatePath("/dashboard/admin/reports");
    return { success: true, message: "Punched out successfully!" };
  } catch (error) {
    console.error("Error in recordPunchOutAction:", error);
    return {
      success: false,
      message: error instanceof Error ? error.message : "Failed to record punch out.",
    };
  }
}

