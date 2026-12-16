"use server";

import { revalidatePath } from "next/cache";
import { generateLeaveStatusEmail, sendEmployeeOnboardingEmail, sendPasswordResetEmail } from "@/lib/email";
import { runPayrollForEmployees, updateStatutorySettings, db, getAppUser, getFallbackUserId } from "@/lib/data";
import { formatLocalDate, parseLocalDate } from "@/lib/utils";
import { format, parseISO, differenceInDays } from "date-fns";
import { z } from "zod";
import { auth, clerkClient } from "@clerk/nextjs/server";
import nodemailer from "nodemailer";
import { generateIcsContent } from "@/lib/calendar";
import { ensurePasswordColumnExists, hashPassword } from "@/lib/auth";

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
      cc: EMAIL_CC, // NEW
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

// --- LEAVE REQUEST ACTIONS ---

type ReviewLeaveRequestResult = {
  success: boolean;
  message: string;
};

const ReviewRequestSchema = z
  .object({
    requestId: z.string().uuid(),
    action: z.enum(["approve", "reject"]),
    rejectionReason: z.string().optional(),
  })
  .refine(
    (data) => {
      if (data.action === "reject") {
        return data.rejectionReason && data.rejectionReason.length > 10;
      }
      return true;
    },
    {
      message: "A rejection reason of at least 10 characters is required.",
      path: ["rejectionReason"],
    },
  );

export async function reviewLeaveRequestAction(
  prevState: FormState,
  formData: FormData,
): Promise<FormState> {
  let managerId: string | null = null;
  try {
    const authObj = await auth();
    managerId = authObj?.userId || null;
  } catch {
    // ignore
  }
  if (!managerId) {
    managerId = await getFallbackUserId();
  }

  const action = formData.get("action");

  const dataToValidate: any = {
    requestId: formData.get("requestId"),
    action: action,
  };

  if (action === "reject") {
    dataToValidate.rejectionReason = formData.get("rejectionReason");
  }

  const validatedFields = ReviewRequestSchema.safeParse(dataToValidate);

  if (!validatedFields.success) {
    return {
      success: false,
      message: "Invalid data provided.",
      errors: validatedFields.error.flatten().fieldErrors,
    };
  }

  const { requestId, rejectionReason } = validatedFields.data;
  const newStatus = action === "approve" ? "Approved" : "Rejected";

  try {
    if (!db) throw new Error("Database not configured");

    // Fetch all necessary info in one go
    const requestQuery = await db.query(
      `
            SELECT 
                lr.manager_id, 
                lr.employee_id,
                lr.status,
                e.name as "employeeName",
                e.email as "employeeEmail",
                lt.name as "leaveType",
                TO_CHAR(lr.start_date, 'YYYY-MM-DD') as start_date,
                TO_CHAR(lr.end_date, 'YYYY-MM-DD') as end_date,
                lr.reason
            FROM leave_requests lr
            JOIN employees e ON lr.employee_id = e.id
            JOIN leave_types lt ON lr.leave_type_id = lt.id
            WHERE lr.id = $1
        `,
      [requestId],
    );

    if (requestQuery.rows.length === 0) {
      return { success: false, message: "Error: Request not found." };
    }

    const requestInfo = requestQuery.rows[0];

    // Check for admin role as well as manager
    const user = await getAppUser(managerId);
    const isAdmin = user?.roleName === "Administrator";
    if (requestInfo.manager_id !== managerId && !isAdmin) {
      return {
        success: false,
        message:
          "Authorization Error: You are not authorized to review this request.",
      };
    }

    if (requestInfo.status !== "Pending") {
      return {
        success: false,
        message: `This request has already been ${String(requestInfo.status).toLowerCase()}.`,
      };
    }

    const updateResult = await db.query(
      "UPDATE leave_requests SET status = $1, rejection_reason = $2 WHERE id = $3 AND status = 'Pending'",
      [newStatus, newStatus === "Rejected" ? rejectionReason : null, requestId],
    );
    if (!updateResult.rowCount) {
      return { success: false, message: "This request has already been reviewed." };
    }

    // Send email notification
    if (requestInfo.employeeEmail) {
      const emailContent = await generateLeaveStatusEmail({
        recipientName: requestInfo.employeeName,
        recipientRole: "employee",
        employeeName: requestInfo.employeeName,
        leaveType: requestInfo.leaveType,
        startDate: formatLocalDate(requestInfo.start_date, "yyyy-MM-dd"),
        endDate: formatLocalDate(requestInfo.end_date, "yyyy-MM-dd"),
        status: newStatus as "Approved" | "Rejected",
        leaveBalanceCount: requestInfo?.leaveBalanceCount,
      });

      let attachments;
      if (newStatus === "Approved") {
        const icsContent = generateIcsContent({
          title: `Leave: ${requestInfo.employeeName}`,
          description: `Leave Type: ${requestInfo.leaveType}. Reason: ${
            requestInfo.reason || "N/A"
          }`,
          startDate: parseLocalDate(requestInfo.start_date),
          endDate: parseLocalDate(requestInfo.end_date),
        });
        attachments = [
          {
            filename: "invite.ics",
            content: icsContent,
            contentType: "text/calendar",
          },
        ];
      }

      sendEmail(
        requestInfo.employeeEmail,
        emailContent.subject,
        emailContent.body,
        attachments,
      ).catch((error) => {
        console.error("Failed to send email:", error);
      });
    } else {
      console.warn(
        `Employee ${requestInfo.employeeName} does not have an email address. Cannot send notification.`,
      );
    }

    revalidatePath("/dashboard/manager");
    revalidatePath("/dashboard/admin");
    revalidatePath("/dashboard");

    return {
      success: true,
      message: `Request has been ${newStatus.toLowerCase()}.`,
    };
  } catch (error) {
    console.error(`Failed to ${action} leave request:`, error);
    const errorMessage =
      error instanceof Error ? error.message : "An unexpected error occurred.";
    return {
      success: false,
      message: `Failed to update request. ${errorMessage}`,
    };
  }
}

export async function batchReviewLeaveRequestsAction(
  requestIds: string[],
  action: "approve" | "reject",
  rejectionReason?: string
): Promise<{ success: boolean; message: string; count?: number }> {
  if (!requestIds || requestIds.length === 0) {
    return { success: false, message: "No leave requests selected." };
  }

  let managerId: string | null = null;
  try {
    const authObj = await auth();
    managerId = authObj?.userId || null;
  } catch {
    // ignore
  }
  if (!managerId) {
    managerId = await getFallbackUserId();
  }

  const newStatus = action === "approve" ? "Approved" : "Rejected";

  try {
    if (!db) throw new Error("Database not configured");

    const user = await getAppUser(managerId);
    const isAdmin = user?.roleName === "Administrator";

    let queryText = "";
    let params: any[] = [];

    if (isAdmin) {
      queryText = `
        UPDATE leave_requests 
        SET status = $1, rejection_reason = $2 
        WHERE id = ANY($3::text[]) AND status = 'Pending'
        RETURNING id, employee_id, leave_type_id, start_date, end_date, reason;
      `;
      params = [newStatus, newStatus === "Rejected" ? rejectionReason || null : null, requestIds];
    } else {
      queryText = `
        UPDATE leave_requests 
        SET status = $1, rejection_reason = $2 
        WHERE id = ANY($3::text[]) AND manager_id = $4 AND status = 'Pending'
        RETURNING id, employee_id, leave_type_id, start_date, end_date, reason;
      `;
      params = [newStatus, newStatus === "Rejected" ? rejectionReason || null : null, requestIds, managerId];
    }

    const res = await db.query(queryText, params);
    const updatedCount = res.rowCount || 0;

    for (const row of res.rows) {
      try {
        const empRes = await db.query("SELECT name, email FROM employees WHERE id = $1", [row.employee_id]);
        const ltRes = await db.query("SELECT name FROM leave_types WHERE id = $1", [row.leave_type_id]);
        if (empRes.rows.length > 0 && ltRes.rows.length > 0) {
          const emp = empRes.rows[0];
          const lt = ltRes.rows[0];
          if (emp.email) {
            const startDateStr = formatLocalDate(row.start_date, "yyyy-MM-dd");
            const endDateStr = formatLocalDate(row.end_date, "yyyy-MM-dd");
            const emailContent = await generateLeaveStatusEmail({
              recipientName: emp.name,
              recipientRole: "employee",
              employeeName: emp.name,
              leaveType: lt.name,
              startDate: startDateStr,
              endDate: endDateStr,
              status: newStatus as "Approved" | "Rejected",
            });
            let attachments;
            if (newStatus === "Approved") {
              const icsContent = generateIcsContent({
                title: `Leave: ${emp.name}`,
                description: `Leave Type: ${lt.name}. Reason: ${row.reason || "N/A"}`,
                startDate: parseLocalDate(row.start_date),
                endDate: parseLocalDate(row.end_date),
              });
              attachments = [{ filename: "invite.ics", content: icsContent, contentType: "text/calendar" }];
            }
            sendEmail(emp.email, emailContent.subject, emailContent.body, attachments).catch(() => {});
          }
        }
      } catch (err) {
        console.error("Error sending batch status email:", err);
      }
    }

    revalidatePath("/dashboard/manager");
    revalidatePath("/dashboard/admin");
    revalidatePath("/dashboard");

    return {
      success: true,
      message: `Successfully ${newStatus.toLowerCase()} ${updatedCount} leave request${updatedCount === 1 ? "" : "s"}.`,
      count: updatedCount,
    };
  } catch (error) {
    console.error(`Failed batch review:`, error);
    return {
      success: false,
      message: error instanceof Error ? error.message : "Batch operation failed.",
    };
  }
}

export async function createLeaveOnBehalfAction(
  prevState: FormState,
  formData: FormData
): Promise<FormState> {
  let adminId: string | null = null;
  try {
    const authObj = await auth();
    adminId = authObj?.userId || null;
  } catch {
    // ignore
  }
  if (!adminId) {
    adminId = await getFallbackUserId();
  }

  const employeeId = formData.get("employeeId") as string;
  const leaveTypeId = formData.get("leaveTypeId") as string;
  const fromStr = formData.get("dates.from") as string;
  const toStr = formData.get("dates.to") as string;
  const reason = (formData.get("reason") as string) || "Created on behalf by Admin/Manager";
  const statusOption = (formData.get("status") as string) || "Approved";
  const isFirstDayHalf = formData.get("isFirstDayHalf") === "true" || formData.get("isFirstDayHalf") === "on";
  const isLastDayHalf = formData.get("isLastDayHalf") === "true" || formData.get("isLastDayHalf") === "on";

  if (!employeeId || !leaveTypeId || !fromStr || !toStr) {
    return {
      success: false,
      message: "Please fill in all required fields (Employee, Leave Type, and Dates).",
    };
  }

  const startDate = parseLocalDate(fromStr);
  const endDate = parseLocalDate(toStr);
  const startDateStr = format(startDate, "yyyy-MM-dd");
  const endDateStr = format(endDate, "yyyy-MM-dd");

  let days = differenceInDays(endDate, startDate) + 1;
  if (isFirstDayHalf) days -= 0.5;
  if (isLastDayHalf && startDate.getTime() !== endDate.getTime()) days -= 0.5;
  if (days <= 0) {
    return { success: false, message: "End date must be on or after start date." };
  }

  try {
    if (!db) throw new Error("Database not configured");

    const targetEmp = await getAppUser(employeeId);
    if (!targetEmp) {
      return { success: false, message: "Selected employee not found." };
    }

    await db.query(
      `INSERT INTO leave_requests (employee_id, leave_type_id, start_date, end_date, days, reason, status, manager_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        employeeId,
        leaveTypeId,
        startDateStr,
        endDateStr,
        days,
        reason,
        statusOption,
        targetEmp.managerId || adminId,
      ]
    );

    const ltResult = await db.query("SELECT name FROM leave_types WHERE id = $1", [leaveTypeId]);
    const leaveTypeName = ltResult.rows[0]?.name || "Leave";

    if (targetEmp.email) {
      const emailContent = await generateLeaveStatusEmail({
        recipientName: targetEmp.name,
        recipientRole: "employee",
        employeeName: targetEmp.name,
        leaveType: leaveTypeName,
        startDate: startDateStr,
        endDate: endDateStr,
        status: statusOption as "Approved" | "Pending",
      });
      sendEmail(targetEmp.email, emailContent.subject, emailContent.body).catch(() => {});
    }

    revalidatePath("/dashboard/admin");
    revalidatePath("/dashboard/manager");
    revalidatePath("/dashboard");

    return {
      success: true,
      message: `Successfully created ${statusOption.toLowerCase()} leave request for ${targetEmp.name}.`,
    };
  } catch (error) {
    console.error("Failed to create leave on behalf:", error);
    return {
      success: false,
      message: error instanceof Error ? error.message : "Failed to create leave request.",
    };
  }
}

export async function deleteLeaveRequestByManagerAction(
  requestId: string,
): Promise<DeleteResult> {
  let managerId: string | null = null;
  try {
    const authObj = await auth();
    managerId = authObj?.userId || null;
  } catch {
    // ignore
  }
  if (!managerId) {
    managerId = await getFallbackUserId();
  }

  try {
    if (!db) {
      return { success: false, message: "Database not configured." };
    }

    const requestQuery = await db.query(
      `SELECT manager_id FROM leave_requests WHERE id = $1`,
      [requestId],
    );

    if (requestQuery.rows.length === 0) {
      return { success: false, message: "Error: Request not found." };
    }

    const request = requestQuery.rows[0];

    // We can add an extra check for Admin role here if needed in the future
    if (request.manager_id !== managerId) {
      return {
        success: false,
        message:
          "Authorization Error: You can only delete requests for your team.",
      };
    }

    await db.query("DELETE FROM leave_requests WHERE id = $1", [requestId]);

    revalidatePath("/dashboard");
    revalidatePath("/dashboard/manager");
    revalidatePath("/dashboard/admin");

    return { success: true, message: "Leave request deleted successfully." };
  } catch (error) {
    console.error("Database Error:", error);
    return {
      success: false,
      message: "Database Error: Failed to delete leave request.",
    };
  }
}

// --- GENERIC FORM ACTION STATE ---
export type FormState = {
  message: string;
  errors?: Record<string, string[] | undefined>;
  success: boolean;
};

// --- GENERIC DELETE ACTION ---
type DeleteResult = { success: boolean; message: string };

async function performDelete(
  tableName: string,
  id: string,
  revalidationPath: string,
  entityName: string,
): Promise<DeleteResult> {
  try {
    if (!db) throw new Error("Database not configured");
    await db.query(`DELETE FROM ${tableName} WHERE id = $1`, [id]);
    revalidatePath(revalidationPath);
    return { success: true, message: `${entityName} deleted successfully.` };
  } catch (error) {
    console.error("Database Error:", error);
    if (error instanceof Error && "code" in error && error.code === "23503") {
      return {
        success: false,
        message: `Database Error: Cannot delete this ${entityName.toLowerCase()} as it is being used by another record.`,
      };
    }
    return {
      success: false,
      message: `Database Error: Failed to delete ${entityName.toLowerCase()}.`,
    };
  }
}

// --- HOLIDAY ACTIONS ---
const HolidaySchema = z.object({
  name: z.string().min(3, "Holiday name must be at least 3 characters."),
  date: z.string().refine((val) => !isNaN(Date.parse(val)), "Invalid date."),
});

export async function createHolidayAction(
  prevState: FormState,
  formData: FormData,
): Promise<FormState> {
  const validatedFields = HolidaySchema.safeParse({
    name: formData.get("name"),
    date: formData.get("date"),
  });

  if (!validatedFields.success) {
    return {
      success: false,
      message: "Failed to create holiday.",
      errors: validatedFields.error.flatten().fieldErrors,
    };
  }
  const { name, date } = validatedFields.data;

  try {
    if (!db) throw new Error("Database not configured");
    const holidayDate = parseLocalDate(date);
    await db.query("INSERT INTO holidays (name, date) VALUES ($1, $2)", [
      name,
      holidayDate,
    ]);

    try {
      const employeesResult = await db.query(
        "SELECT name, email FROM employees WHERE email IS NOT NULL AND BTRIM(email) <> ''",
      );
      const icsContent = generateIcsContent({
        title: name,
        description: `Company holiday: ${name}`,
        startDate: holidayDate,
        endDate: holidayDate,
      });
      const safeName = name.replace(/[&<>\"']/g, (character) => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '\"': "&quot;",
        "'": "&#39;",
      })[character]!);
      const dateLabel = format(holidayDate, "MMMM d, yyyy");

      const notifications = await Promise.allSettled(
        employeesResult.rows.map((employee: { name: string; email: string }) =>
          sendEmail(
            employee.email,
            `Company Holiday: ${name}`,
            `<p>Hello ${employee.name},</p><p>A company holiday has been added to the calendar:</p><p><strong>${safeName}</strong> — ${dateLabel}</p><p>Add it to your calendar using the attached invitation.</p>`,
            [{
              filename: "company-holiday.ics",
              content: icsContent,
              contentType: "text/calendar",
            }],
          ),
        ),
      );
      const failedNotifications = notifications.filter((result) => result.status === "rejected").length;
      if (failedNotifications > 0) {
        console.error(`Failed to notify ${failedNotifications} employees about holiday: ${name}`);
      }
    } catch (notificationError) {
      console.error("Holiday was created, but employee notifications failed:", notificationError);
    }

    revalidatePath("/dashboard/calendar");
    return { success: true, message: `Created holiday "${name}".` };
  } catch (error) {
    console.error("Database Error:", error);
    return {
      success: false,
      message:
        "Database Error: Failed to create holiday. Does it already exist on this date?",
    };
  }
}

export async function deleteHolidayAction(id: string): Promise<DeleteResult> {
  return performDelete("holidays", id, "/dashboard/calendar", "Holiday");
}

// --- ROLE ACTIONS ---
const RoleSchema = z.object({
  name: z.string().min(3, "Role name must be at least 3 characters."),
});

export async function createRoleAction(
  prevState: FormState,
  formData: FormData,
): Promise<FormState> {
  const validatedFields = RoleSchema.safeParse({ name: formData.get("name") });

  if (!validatedFields.success) {
    return {
      success: false,
      message: "Failed to create role.",
      errors: validatedFields.error.flatten().fieldErrors,
    };
  }

  try {
    if (!db) throw new Error("Database not configured");
    await db.query("INSERT INTO roles (name) VALUES ($1)", [
      validatedFields.data.name,
    ]);
    revalidatePath("/dashboard/admin/roles");
    return {
      success: true,
      message: `Created role "${validatedFields.data.name}".`,
    };
  } catch (error) {
    console.error("Database Error:", error);
    return {
      success: false,
      message: "Database Error: Failed to create role. Does it already exist?",
    };
  }
}

const UpdateRoleSchema = RoleSchema.extend({ id: z.string().uuid() });
export async function updateRoleAction(
  prevState: FormState,
  formData: FormData,
): Promise<FormState> {
  const validatedFields = UpdateRoleSchema.safeParse({
    id: formData.get("id"),
    name: formData.get("name"),
  });
  if (!validatedFields.success) {
    return {
      success: false,
      message: "Failed to update role.",
      errors: validatedFields.error.flatten().fieldErrors,
    };
  }
  try {
    if (!db) throw new Error("Database not configured");
    await db.query("UPDATE roles SET name = $1 WHERE id = $2", [
      validatedFields.data.name,
      validatedFields.data.id,
    ]);
    revalidatePath("/dashboard/admin/roles");
    return { success: true, message: "Role updated successfully." };
  } catch (error) {
    console.error("Database Error:", error);
    return {
      success: false,
      message: "Database Error: Failed to update role.",
    };
  }
}

export async function deleteRoleAction(id: string): Promise<DeleteResult> {
  return performDelete("roles", id, "/dashboard/admin/roles", "Role");
}

// --- DEPARTMENT ACTIONS ---
const DepartmentSchema = z.object({
  name: z.string().min(2, "Department name must be at least 2 characters."),
  signInTime: z.string().optional().default("09:00"),
  graceTimeMinutes: z.coerce.number().optional().default(15),
  businessAddress: z.string().optional().default("100 Tech Park Way, San Francisco, CA 94105"),
  businessLatitude: z.coerce.number().optional().default(37.7749),
  businessLongitude: z.coerce.number().optional().default(-122.4194),
  allowedRadiusMeters: z.coerce.number().optional().default(500),
});

export async function createDepartmentAction(
  prevState: FormState,
  formData: FormData,
): Promise<FormState> {
  const validatedFields = DepartmentSchema.safeParse({
    name: formData.get("name"),
    signInTime: formData.get("signInTime") || "09:00",
    graceTimeMinutes: formData.get("graceTimeMinutes") || 15,
    businessAddress: formData.get("businessAddress") || "100 Tech Park Way, San Francisco, CA 94105",
    businessLatitude: formData.get("businessLatitude") || 37.7749,
    businessLongitude: formData.get("businessLongitude") || -122.4194,
    allowedRadiusMeters: formData.get("allowedRadiusMeters") || 500,
  });

  if (!validatedFields.success) {
    return {
      success: false,
      message: "Failed to create department.",
      errors: validatedFields.error.flatten().fieldErrors,
    };
  }

  const { ensureAttendanceTablesExist } = await import("@/lib/data");
  await ensureAttendanceTablesExist();

  const { name, signInTime, graceTimeMinutes, businessAddress, businessLatitude, businessLongitude, allowedRadiusMeters } = validatedFields.data;

  try {
    if (!db) {
      const newDept = {
        id: `dept-${Date.now()}`,
        name,
        signInTime,
        graceTimeMinutes,
        businessAddress,
        businessLatitude,
        businessLongitude,
        allowedRadiusMeters,
      };
      const { allDepartments } = await import("@/lib/mock-data");
      allDepartments.push(newDept);
      revalidatePath("/dashboard/admin/departments");
      return {
        success: true,
        message: `Created department "${name}".`,
      };
    }

    await db.query(
      `INSERT INTO departments (name, sign_in_time, grace_time_minutes, business_address, business_latitude, business_longitude, allowed_radius_meters)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [name, signInTime, graceTimeMinutes, businessAddress, businessLatitude, businessLongitude, allowedRadiusMeters]
    );
    revalidatePath("/dashboard/admin/departments");
    return {
      success: true,
      message: `Created department "${name}".`,
    };
  } catch (error) {
    console.error("Database Error:", error);
    return {
      success: false,
      message: "Database Error: Failed to create department. Does it already exist?",
    };
  }
}

const UpdateDepartmentSchema = DepartmentSchema.extend({
  id: z.string(),
});

export async function updateDepartmentAction(
  prevState: FormState,
  formData: FormData,
): Promise<FormState> {
  const validatedFields = UpdateDepartmentSchema.safeParse({
    id: formData.get("id"),
    name: formData.get("name"),
    signInTime: formData.get("signInTime") || "09:00",
    graceTimeMinutes: formData.get("graceTimeMinutes") || 15,
    businessAddress: formData.get("businessAddress") || "100 Tech Park Way, San Francisco, CA 94105",
    businessLatitude: formData.get("businessLatitude") || 37.7749,
    businessLongitude: formData.get("businessLongitude") || -122.4194,
    allowedRadiusMeters: formData.get("allowedRadiusMeters") || 500,
  });

  if (!validatedFields.success) {
    return {
      success: false,
      message: "Failed to update department.",
      errors: validatedFields.error.flatten().fieldErrors,
    };
  }

  const { ensureAttendanceTablesExist } = await import("@/lib/data");
  await ensureAttendanceTablesExist();

  const { id, name, signInTime, graceTimeMinutes, businessAddress, businessLatitude, businessLongitude, allowedRadiusMeters } = validatedFields.data;

  try {
    if (!db) {
      const { allDepartments } = await import("@/lib/mock-data");
      const dept = allDepartments.find((d) => d.id === id);
      if (dept) {
        dept.name = name;
        dept.signInTime = signInTime;
        dept.graceTimeMinutes = graceTimeMinutes;
        dept.businessAddress = businessAddress;
        dept.businessLatitude = businessLatitude;
        dept.businessLongitude = businessLongitude;
        dept.allowedRadiusMeters = allowedRadiusMeters;
      }
      revalidatePath("/dashboard/admin/departments");
      return { success: true, message: "Department updated successfully." };
    }

    await db.query(
      `UPDATE departments 
       SET name = $1, sign_in_time = $2, grace_time_minutes = $3, business_address = $4, business_latitude = $5, business_longitude = $6, allowed_radius_meters = $7
       WHERE id = $8`,
      [name, signInTime, graceTimeMinutes, businessAddress, businessLatitude, businessLongitude, allowedRadiusMeters, id]
    );
    revalidatePath("/dashboard/admin/departments");
    return { success: true, message: "Department updated successfully." };
  } catch (error) {
    console.error("Database Error:", error);
    return {
      success: false,
      message: "Database Error: Failed to update department.",
    };
  }
}

export async function deleteDepartmentAction(
  id: string,
): Promise<DeleteResult> {
  return performDelete(
    "departments",
    id,
    "/dashboard/admin/departments",
    "Department",
  );
}

// --- LEAVE TYPE ACTIONS ---
const LeaveTypeSchema = z.object({
  name: z.string().min(3, "Name must be at least 3 characters."),
  description: z.string().optional(),
});
export async function createLeaveTypeAction(
  prevState: FormState,
  formData: FormData,
): Promise<FormState> {
  const validatedFields = LeaveTypeSchema.safeParse({
    name: formData.get("name"),
    description: formData.get("description"),
  });

  if (!validatedFields.success) {
    return {
      success: false,
      message: "Failed to create leave type.",
      errors: validatedFields.error.flatten().fieldErrors,
    };
  }

  const { name, description } = validatedFields.data;
  try {
    if (!db) throw new Error("Database not configured");
    await db.query(
      "INSERT INTO leave_types (name, description) VALUES ($1, $2)",
      [name, description],
    );
    revalidatePath("/dashboard/admin/leave-types");
    return { success: true, message: `Created leave type "${name}".` };
  } catch (error) {
    console.error("Database Error:", error);
    return {
      success: false,
      message:
        "Database Error: Failed to create leave type. Does it already exist?",
    };
  }
}

const UpdateLeaveTypeSchema = LeaveTypeSchema.extend({ id: z.string().uuid() });
export async function updateLeaveTypeAction(
  prevState: FormState,
  formData: FormData,
): Promise<FormState> {
  const validatedFields = UpdateLeaveTypeSchema.safeParse({
    id: formData.get("id"),
    name: formData.get("name"),
    description: formData.get("description"),
  });
  if (!validatedFields.success) {
    return {
      success: false,
      message: "Failed to update leave type.",
      errors: validatedFields.error.flatten().fieldErrors,
    };
  }
  const { id, name, description } = validatedFields.data;
  try {
    if (!db) throw new Error("Database not configured");
    await db.query(
      "UPDATE leave_types SET name = $1, description = $2 WHERE id = $3",
      [name, description, id],
    );
    revalidatePath("/dashboard/admin/leave-types");
    return { success: true, message: "Leave type updated successfully." };
  } catch (error) {
    console.error("Database Error:", error);
    return {
      success: false,
      message: "Database Error: Failed to update leave type.",
    };
  }
}

export async function deleteLeaveTypeAction(id: string): Promise<DeleteResult> {
  return performDelete(
    "leave_types",
    id,
    "/dashboard/admin/leave-types",
    "Leave Type",
  );
}

// --- LEAVE POLICY (GROUP) ACTIONS ---
const LeavePolicySchema = z.object({
  roleId: z.string().uuid("Please select a valid role."),
  leaveTypeId: z.string().uuid("Please select a valid leave type."),
  daysAllowed: z.coerce
    .number()
    .int()
    .min(0, "Days must be a positive number."),
});
export async function createLeavePolicyAction(
  prevState: FormState,
  formData: FormData,
): Promise<FormState> {
  const validatedFields = LeavePolicySchema.safeParse({
    roleId: formData.get("roleId"),
    leaveTypeId: formData.get("leaveTypeId"),
    daysAllowed: formData.get("daysAllowed"),
  });

  if (!validatedFields.success) {
    return {
      success: false,
      message: "Failed to create policy.",
      errors: validatedFields.error.flatten().fieldErrors,
    };
  }

  const { roleId, leaveTypeId, daysAllowed } = validatedFields.data;
  try {
    if (!db) throw new Error("Database not configured");
    await db.query(
      "INSERT INTO leave_policies (role_id, leave_type_id, days_allowed) VALUES ($1, $2, $3)",
      [roleId, leaveTypeId, daysAllowed],
    );
    revalidatePath("/dashboard/admin/leave-groups");
    return { success: true, message: "Successfully created new leave policy." };
  } catch (error) {
    console.error("Database Error:", error);
    return {
      success: false,
      message:
        "Database Error: Failed to create leave policy. Does a policy for this role and leave type already exist?",
    };
  }
}

const UpdateLeavePolicySchema = LeavePolicySchema.extend({
  id: z.string().uuid(),
});
export async function updateLeavePolicyAction(
  prevState: FormState,
  formData: FormData,
): Promise<FormState> {
  const validatedFields = UpdateLeavePolicySchema.safeParse({
    id: formData.get("id"),
    roleId: formData.get("roleId"),
    leaveTypeId: formData.get("leaveTypeId"),
    daysAllowed: formData.get("daysAllowed"),
  });
  if (!validatedFields.success) {
    return {
      success: false,
      message: "Failed to update policy.",
      errors: validatedFields.error.flatten().fieldErrors,
    };
  }
  const { id, roleId, leaveTypeId, daysAllowed } = validatedFields.data;
  try {
    if (!db) throw new Error("Database not configured");
    await db.query(
      "UPDATE leave_policies SET role_id = $1, leave_type_id = $2, days_allowed = $3 WHERE id = $4",
      [roleId, leaveTypeId, daysAllowed, id],
    );
    revalidatePath("/dashboard/admin/leave-groups");
    return { success: true, message: "Leave policy updated successfully." };
  } catch (error) {
    console.error("Database Error:", error);
    return {
      success: false,
      message: "Database Error: Failed to update leave policy.",
    };
  }
}

export async function deleteLeavePolicyAction(
  id: string,
): Promise<DeleteResult> {
  return performDelete(
    "leave_policies",
    id,
    "/dashboard/admin/leave-groups",
    "Leave Policy",
  );
}

// --- CARRY FORWARD POLICY ACTIONS ---
const CarryForwardPolicySchema = z.object({
  leaveTypeId: z.string().uuid("Please select a valid leave type."),
  maxDays: z.coerce
    .number()
    .int()
    .min(0, "Max days must be a positive number."),
  expiryMonths: z.coerce
    .number()
    .int()
    .min(1, "Expiry must be at least 1 month."),
});
export async function createCarryForwardPolicyAction(
  prevState: FormState,
  formData: FormData,
): Promise<FormState> {
  const validatedFields = CarryForwardPolicySchema.safeParse({
    leaveTypeId: formData.get("leaveTypeId"),
    maxDays: formData.get("maxDays"),
    expiryMonths: formData.get("expiryMonths"),
  });

  if (!validatedFields.success) {
    return {
      success: false,
      message: "Failed to create policy.",
      errors: validatedFields.error.flatten().fieldErrors,
    };
  }

  const { leaveTypeId, maxDays, expiryMonths } = validatedFields.data;
  try {
    if (!db) throw new Error("Database not configured");
    await db.query(
      "INSERT INTO carry_forward_policies (leave_type_id, max_days, expiry_months) VALUES ($1, $2, $3)",
      [leaveTypeId, maxDays, expiryMonths],
    );
    revalidatePath("/dashboard/admin/carry-forward");
    return {
      success: true,
      message: "Successfully created new carry-forward policy.",
    };
  } catch (error) {
    console.error("Database Error:", error);
    return {
      success: false,
      message:
        "Database Error: Failed to create policy. Does a policy for this leave type already exist?",
    };
  }
}

const UpdateCarryForwardPolicySchema = CarryForwardPolicySchema.extend({
  id: z.string().uuid(),
});
export async function updateCarryForwardPolicyAction(
  prevState: FormState,
  formData: FormData,
): Promise<FormState> {
  const validatedFields = UpdateCarryForwardPolicySchema.safeParse({
    id: formData.get("id"),
    leaveTypeId: formData.get("leaveTypeId"),
    maxDays: formData.get("maxDays"),
    expiryMonths: formData.get("expiryMonths"),
  });
  if (!validatedFields.success) {
    return {
      success: false,
      message: "Failed to update policy.",
      errors: validatedFields.error.flatten().fieldErrors,
    };
  }
  const { id, leaveTypeId, maxDays, expiryMonths } = validatedFields.data;
  try {
    if (!db) throw new Error("Database not configured");
    await db.query(
      "UPDATE carry_forward_policies SET leave_type_id = $1, max_days = $2, expiry_months = $3 WHERE id = $4",
      [leaveTypeId, maxDays, expiryMonths, id],
    );
    revalidatePath("/dashboard/admin/carry-forward");
    return {
      success: true,
      message: "Carry-forward policy updated successfully.",
    };
  } catch (error) {
    console.error("Database Error:", error);
    return {
      success: false,
      message: "Database Error: Failed to update policy.",
    };
  }
}

export async function deleteCarryForwardPolicyAction(
  id: string,
): Promise<DeleteResult> {
  return performDelete(
    "carry_forward_policies",
    id,
    "/dashboard/admin/carry-forward",
    "Carry-Forward Policy",
  );
}

// --- EMPLOYEE ACTIONS ---
const EmployeeSchema = z.object({
  id: z.string().optional(),
  name: z.string().min(3, "Name must be at least 3 characters."),
  email: z.string().email("Please enter a valid email."),
  roleId: z.string().uuid("Please select a valid role."),
  departmentId: z.string().uuid("Please select a valid department."),
  managerId: z.string().nullable().optional(),
  employeeId: z.string().optional(),
  phoneNumber: z.string().optional(),
  emergencyContactNumber: z.string().optional(),
  bloodGroup: z.string().optional(),
  password: z.string().optional(),
});

export async function createEmployeeAction(
  prevState: FormState,
  formData: FormData,
): Promise<FormState> {
  const rawManagerId = formData.get("managerId");
  const managerId =
    rawManagerId === "null" || rawManagerId === "" ? null : rawManagerId;

  const rawId = (formData.get("id") as string)?.trim();
  const finalId = rawId && rawId.length > 0 ? rawId : `user_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

  const rawEmpCode = (formData.get("employeeId") as string)?.trim();
  const finalEmpCode = rawEmpCode && rawEmpCode.length > 0 ? rawEmpCode : null;

  const rawEmail = (formData.get("email") as string)?.trim().toLowerCase();

  const validatedFields = EmployeeSchema.safeParse({
    id: finalId,
    name: formData.get("name"),
    email: rawEmail,
    roleId: formData.get("roleId"),
    departmentId: formData.get("departmentId"),
    managerId: managerId,
    employeeId: rawEmpCode,
    phoneNumber: formData.get("phoneNumber"),
    emergencyContactNumber: formData.get("emergencyContactNumber"),
    bloodGroup: formData.get("bloodGroup"),
    password: formData.get("password"),
  });

  if (!validatedFields.success) {
    return {
      success: false,
      message: "Failed to create employee.",
      errors: validatedFields.error.flatten().fieldErrors,
    };
  }

  const {
    name,
    email,
    roleId,
    departmentId,
    phoneNumber,
    emergencyContactNumber,
    bloodGroup,
  } = validatedFields.data;
  const finalManagerId = validatedFields.data.managerId; // Use validated managerId

  const avatarUrl = `https://placehold.co/100x100.png`; // Default avatar

  if (!db) {
    revalidatePath("/dashboard/admin/employees");
    revalidatePath("/dashboard");
    return {
      success: true,
      message: `Created employee "${name}" successfully.`,
    };
  }
  const client = await db.connect();

  try {
    await client.query("BEGIN");
    await ensurePasswordColumnExists();

    const rawPassword = (formData.get("password") as string)?.trim() || "Password@123";
    const hashedPassword = await hashPassword(rawPassword);

    // Check if email already exists
    const existingEmail = await client.query(
      "SELECT id FROM employees WHERE LOWER(email) = LOWER($1)",
      [email]
    );
    if (existingEmail.rows.length > 0) {
      await client.query("ROLLBACK");
      return {
        success: false,
        message: `An employee with the email "${email}" already exists.`,
      };
    }

    // Check if Clerk User ID already exists
    const existingId = await client.query(
      "SELECT email FROM employees WHERE id = $1",
      [finalId]
    );
    if (existingId.rows.length > 0) {
      await client.query("ROLLBACK");
      return {
        success: false,
        message: `An employee with Clerk User ID "${finalId}" already exists.`,
      };
    }

    // Check if employee code already exists if provided
    if (finalEmpCode) {
      const existingEmpCode = await client.query(
        "SELECT id FROM employees WHERE employee_id = $1",
        [finalEmpCode]
      );
      if (existingEmpCode.rows.length > 0) {
        await client.query("ROLLBACK");
        return {
          success: false,
          message: `An employee with Employee ID "${finalEmpCode}" already exists.`,
        };
      }
    }

    await client.query(
      `INSERT INTO employees (id, name, email, avatar_url, role_id, department_id, manager_id, leave_history, employee_id, phone_number, emergency_contact_number, blood_group, password) 
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [
        finalId,
        name,
        email,
        avatarUrl,
        roleId,
        departmentId,
        finalManagerId,
        "",
        finalEmpCode,
        phoneNumber || null,
        emergencyContactNumber || null,
        bloodGroup || null,
        hashedPassword,
      ],
    );

    // Get leave policies for the new role
    const policiesRes = await client.query(
      "SELECT leave_type_id, days_allowed FROM leave_policies WHERE role_id = $1",
      [roleId],
    );

    // Insert initial leave balances
    const currentYear = new Date().getFullYear();
    for (const policy of policiesRes.rows) {
      await client.query(
        "INSERT INTO leave_balances (employee_id, leave_type_id, balance, year) VALUES ($1, $2, $3, $4)",
        [finalId, policy.leave_type_id, policy.days_allowed, currentYear],
      );
    }

    // Lookup role and department names for email notification
    let roleName = null;
    let departmentName = null;
    try {
      const roleRes = await client.query("SELECT name FROM roles WHERE id = $1", [roleId]);
      if (roleRes.rows.length > 0) roleName = roleRes.rows[0].name;
      const deptRes = await client.query("SELECT name FROM departments WHERE id = $1", [departmentId]);
      if (deptRes.rows.length > 0) departmentName = deptRes.rows[0].name;
    } catch {
      // Ignore lookup failure for email
    }

    await client.query("COMMIT");

    // Send onboarding email with login credentials
    try {
      await sendEmployeeOnboardingEmail({
        name,
        email,
        password: rawPassword,
        employeeId: finalEmpCode,
        roleName,
        departmentName,
      });
    } catch (e) {
      console.error("Failed to send welcome email:", e);
    }

    revalidatePath("/dashboard/admin/employees");
    revalidatePath("/dashboard");
    return {
      success: true,
      message: `Created employee "${name}" with default password "${rawPassword}" and sent onboarding email to ${email}.`,
    };
  } catch (error: any) {
    await client.query("ROLLBACK");
    console.error("Database Error:", error);
    const errDetail = error?.detail || error?.message || "";
    if (errDetail.includes("employees_pkey") || errDetail.includes("id")) {
      return {
        success: false,
        message: `Failed to create employee: User ID "${finalId}" already exists.`,
      };
    }
    if (errDetail.includes("employees_email_key") || errDetail.includes("email")) {
      return {
        success: false,
        message: `Failed to create employee: Email "${email}" already exists.`,
      };
    }
    if (errDetail.includes("employee_id")) {
      return {
        success: false,
        message: `Failed to create employee: Employee ID "${finalEmpCode}" already exists.`,
      };
    }
    return {
      success: false,
      message: `Failed to create employee: ${error instanceof Error ? error.message : "Database error"}`,
    };
  } finally {
    client.release();
  }
}

const UpdateEmployeeSchema = z.object({
  id: z.string().min(1, "Employee ID is required."),
  roleId: z.string().uuid("Please select a valid role."),
  departmentId: z.string().uuid("Please select a valid department."),
  managerId: z.string().nullable().optional(),
  employeeId: z.string().optional(),
  phoneNumber: z.string().optional(),
  emergencyContactNumber: z.string().optional(),
  bloodGroup: z.string().optional(),
  password: z.string().optional(),
});

export async function updateEmployeeAction(
  prevState: FormState,
  formData: FormData,
): Promise<FormState> {
  const rawManagerId = formData.get("managerId");
  const managerId =
    rawManagerId === "null" || rawManagerId === "" ? null : rawManagerId;

  const rawPassword = (formData.get("password") as string)?.trim();

  const validatedFields = UpdateEmployeeSchema.safeParse({
    id: formData.get("id"),
    roleId: formData.get("roleId"),
    departmentId: formData.get("departmentId"),
    managerId: managerId,
    employeeId: formData.get("employeeId"),
    phoneNumber: formData.get("phoneNumber"),
    emergencyContactNumber: formData.get("emergencyContactNumber"),
    bloodGroup: formData.get("bloodGroup"),
    password: rawPassword,
  });

  if (!validatedFields.success) {
    return {
      success: false,
      message: "Failed to update employee.",
      errors: validatedFields.error.flatten().fieldErrors,
    };
  }

  const {
    id,
    roleId,
    departmentId,
    employeeId,
    phoneNumber,
    emergencyContactNumber,
    bloodGroup,
    password,
  } = validatedFields.data;
  const finalManagerId = validatedFields.data.managerId; // Use validated managerId

  if (!db) {
    return { success: false, message: "Database not configured." };
  }
  const client = await db.connect();

  try {
    await client.query("BEGIN");
    await ensurePasswordColumnExists();

    // Get old role to see if it changed
    const oldEmployeeRes = await client.query(
      "SELECT role_id FROM employees WHERE id = $1",
      [id],
    );
    const oldRoleId = oldEmployeeRes.rows[0]?.role_id;

    await client.query(
      `UPDATE employees SET 
        role_id = $1, 
        department_id = $2, 
        manager_id = $3,
        employee_id = $4,
        phone_number = $5,
        emergency_contact_number = $6,
        blood_group = $7
       WHERE id = $8`,
      [
        roleId,
        departmentId,
        finalManagerId,
        employeeId,
        phoneNumber,
        emergencyContactNumber,
        bloodGroup,
        id,
      ],
    );

    if (password && password.length > 0) {
      const encryptedPassword = await hashPassword(password);
      await client.query("UPDATE employees SET password = $1 WHERE id = $2", [
        encryptedPassword,
        id,
      ]);
    }

    // If role changed, update leave balances
    if (oldRoleId !== roleId) {
      // This is a simple reset. A more complex implementation might pro-rate balances.
      await client.query("DELETE FROM leave_balances WHERE employee_id = $1", [
        id,
      ]);

      const policiesRes = await client.query(
        "SELECT leave_type_id, days_allowed FROM leave_policies WHERE role_id = $1",
        [roleId],
      );

      const currentYear = new Date().getFullYear();
      for (const policy of policiesRes.rows) {
        await client.query(
          "INSERT INTO leave_balances (employee_id, leave_type_id, balance, year) VALUES ($1, $2, $3, $4)",
          [id, policy.leave_type_id, policy.days_allowed, currentYear],
        );
      }
    }

    await client.query("COMMIT");
    revalidatePath("/dashboard/admin/employees");
    revalidatePath("/dashboard");
    return { success: true, message: "Employee details updated successfully." };
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Database Error:", error);
    return {
      success: false,
      message: "Database Error: Failed to update employee.",
    };
  } finally {
    client.release();
  }
}

export async function deleteEmployeeAction(id: string): Promise<DeleteResult> {
  return performDelete(
    "employees",
    id,
    "/dashboard/admin/employees",
    "Employee",
  );
}
// --- PAYROLL ACTIONS ---
const PayrollComponentSchema = z.object({
  name: z.string().min(3, "Component name must be at least 3 characters."),
  type: z.enum(["Earning", "Deduction"]),
  description: z.string().optional(),
});
export async function createPayrollComponentAction(
  prevState: FormState,
  formData: FormData,
): Promise<FormState> {
  const validatedFields = PayrollComponentSchema.safeParse({
    name: formData.get("name"),
    type: formData.get("type"),
    description: formData.get("description"),
  });

  if (!validatedFields.success) {
    return {
      success: false,
      message: "Failed to create component.",
      errors: validatedFields.error.flatten().fieldErrors,
    };
  }

  const { name, type, description } = validatedFields.data;
  try {
    if (!db) throw new Error("Database not configured");
    await db.query(
      "INSERT INTO payroll_components (name, type, description) VALUES ($1, $2, $3)",
      [name, type, description],
    );
    revalidatePath("/dashboard/admin/payroll/components");
    return { success: true, message: `Created component "${name}".` };
  } catch (error) {
    console.error("Database Error:", error);
    return {
      success: false,
      message:
        "Database Error: Failed to create component. Does it already exist?",
    };
  }
}

const UpdatePayrollComponentSchema = PayrollComponentSchema.extend({
  id: z.string().uuid(),
});
export async function updatePayrollComponentAction(
  prevState: FormState,
  formData: FormData,
): Promise<FormState> {
  const validatedFields = UpdatePayrollComponentSchema.safeParse({
    id: formData.get("id"),
    name: formData.get("name"),
    type: formData.get("type"),
    description: formData.get("description"),
  });
  if (!validatedFields.success) {
    return {
      success: false,
      message: "Failed to update component.",
      errors: validatedFields.error.flatten().fieldErrors,
    };
  }
  const { id, name, type, description } = validatedFields.data;
  try {
    if (!db) throw new Error("Database not configured");
    await db.query(
      "UPDATE payroll_components SET name = $1, type = $2, description = $3 WHERE id = $4",
      [name, type, description, id],
    );
    revalidatePath("/dashboard/admin/payroll/components");
    return {
      success: true,
      message: "Payroll component updated successfully.",
    };
  } catch (error) {
    console.error("Database Error:", error);
    return {
      success: false,
      message: "Database Error: Failed to update component.",
    };
  }
}

export async function deletePayrollComponentAction(
  id: string,
): Promise<DeleteResult> {
  return performDelete(
    "payroll_components",
    id,
    "/dashboard/admin/payroll/components",
    "Payroll Component",
  );
}

const EmployeePayrollSettingSchema = z.object({
  employeeId: z.string().min(1, "Please select an employee."),
  componentId: z.string().uuid("Please select a valid component."),
  value: z.coerce.number().min(0, "Value must be a positive number."),
});
export async function assignEmployeePayrollSettingAction(
  prevState: FormState,
  formData: FormData,
): Promise<FormState> {
  const validatedFields = EmployeePayrollSettingSchema.safeParse({
    employeeId: formData.get("employeeId"),
    componentId: formData.get("componentId"),
    value: formData.get("value"),
  });

  if (!validatedFields.success) {
    return {
      success: false,
      message: "Failed to assign component.",
      errors: validatedFields.error.flatten().fieldErrors,
    };
  }

  const { employeeId, componentId, value } = validatedFields.data;
  try {
    if (!db) throw new Error("Database not configured");
    // Upsert logic: Update if exists, otherwise insert.
    await db.query(
      `
      INSERT INTO employee_payroll_settings (employee_id, component_id, value) 
      VALUES ($1, $2, $3)
      ON CONFLICT (employee_id, component_id) 
      DO UPDATE SET value = $3;
    `,
      [employeeId, componentId, value],
    );
    revalidatePath("/dashboard/admin/payroll/settings");
    return {
      success: true,
      message: "Successfully assigned component to employee.",
    };
  } catch (error) {
    console.error("Database Error:", error);
    return {
      success: false,
      message: "Database Error: Failed to assign component.",
    };
  }
}

export async function deleteEmployeePayrollSettingAction(
  id: string,
): Promise<DeleteResult> {
  return performDelete(
    "employee_payroll_settings",
    id,
    "/dashboard/admin/payroll/settings",
    "Employee Payroll Setting",
  );
}

export async function deletePayslipAction(id: string): Promise<DeleteResult> {
  return performDelete(
    "payslips",
    id,
    "/dashboard/admin/payroll/payslips",
    "Payslip",
  );
}

export async function updatePayslipStatusAction(
  id: string,
  newStatus: string
): Promise<{ success: boolean; message: string }> {
  try {
    if (db) {
      await db.query(
        "UPDATE payslips SET status = $1 WHERE id = $2",
        [newStatus, id]
      );
    } else {
      const found = mock.allPayslips.find((p) => p.id === id);
      if (found) {
        found.status = newStatus;
      }
    }
    revalidatePath("/dashboard/admin/payroll/payslips");
    return {
      success: true,
      message: `Payslip status updated to '${newStatus}'`,
    };
  } catch (error) {
    console.error("Error updating payslip status:", error);
    return {
      success: false,
      message: "Failed to update payslip status.",
    };
  }
}

const RunPayrollSchema = z.object({
  employeeIds: z.string().min(1, "Please select at least one employee."),
  payPeriod: z.object({
    from: z.string(),
    to: z.string(),
  }),
});
export async function runPayrollAction(
  prevState: FormState,
  formData: FormData,
): Promise<FormState> {
  const validatedFields = RunPayrollSchema.safeParse({
    employeeIds: formData.get("employeeIds"),
    payPeriod: {
      from: formData.get("dateFrom"),
      to: formData.get("dateTo"),
    },
  });

  if (!validatedFields.success) {
    return {
      success: false,
      message: "Invalid data provided for payroll run.",
      errors: validatedFields.error.flatten().fieldErrors,
    };
  }

  const { employeeIds, payPeriod } = validatedFields.data;
  const employeeIdArray = employeeIds.split(",");
  const startDate = parseISO(payPeriod.from);
  const endDate = parseISO(payPeriod.to);

  try {
    const result = await runPayrollForEmployees(
      employeeIdArray,
      startDate,
      endDate,
    );
    revalidatePath("/dashboard/admin/payroll/run");
    revalidatePath("/dashboard/admin/payroll/payslips");
    return {
      success: true,
      message: `Successfully ran payroll for ${result.processedCount} employee(s).`,
    };
  } catch (error) {
    console.error("Payroll Run Error:", error);
    const errorMessage =
      error instanceof Error ? error.message : "An unexpected error occurred.";
    return { success: false, message: `Payroll Run Failed: ${errorMessage}` };
  }
}

// --- SCREEN PERMISSION ACTIONS ---
const ScreenPermissionSchema = z.object({
  route: z.string().min(1, "Please select a route."),
  permissionType: z.enum(["employee", "department", "role"]),
  targetId: z.string().min(1, "Please select a target."),
  isDefault: z.preprocess((val) => val === "on", z.boolean()),
});
export async function createScreenPermissionAction(
  prevState: FormState,
  formData: FormData,
): Promise<FormState> {
  const validatedFields = ScreenPermissionSchema.safeParse({
    route: formData.get("route"),
    permissionType: formData.get("permissionType"),
    targetId: formData.get("targetId"),
    isDefault: formData.get("isDefault"),
  });

  if (!validatedFields.success) {
    return {
      success: false,
      message: "Failed to create permission.",
      errors: validatedFields.error.flatten().fieldErrors,
    };
  }

  const { route, permissionType, targetId, isDefault } = validatedFields.data;

  try {
    if (!db) throw new Error("Database not configured");

    // If setting as default, first unset other defaults for the same target
    if (isDefault) {
      await db.query(
        "UPDATE screen_permissions SET is_default = false WHERE permission_type = $1 AND target_id = $2",
        [permissionType, targetId],
      );
    }

    await db.query(
      "INSERT INTO screen_permissions (route, permission_type, target_id, is_default) VALUES ($1, $2, $3, $4)",
      [route, permissionType, targetId, isDefault],
    );
    revalidatePath("/dashboard/admin/permissions");
    return {
      success: true,
      message: "Successfully created new screen permission.",
    };
  } catch (error) {
    console.error("Database Error:", error);
    return {
      success: false,
      message:
        "Database Error: Failed to create permission. Does it already exist for this combination?",
    };
  }
}

const UpdateScreenPermissionSchema = ScreenPermissionSchema.extend({
  id: z.string().uuid(),
});
export async function updateScreenPermissionAction(
  prevState: FormState,
  formData: FormData,
): Promise<FormState> {
  const validatedFields = UpdateScreenPermissionSchema.safeParse({
    id: formData.get("id"),
    route: formData.get("route"),
    permissionType: formData.get("permissionType"),
    targetId: formData.get("targetId"),
    isDefault: formData.get("isDefault"),
  });
  if (!validatedFields.success) {
    return {
      success: false,
      message: "Failed to update permission.",
      errors: validatedFields.error.flatten().fieldErrors,
    };
  }
  const { id, route, permissionType, targetId, isDefault } =
    validatedFields.data;
  try {
    if (!db) throw new Error("Database not configured");

    if (isDefault) {
      await db.query(
        "UPDATE screen_permissions SET is_default = false WHERE permission_type = $1 AND target_id = $2 AND id != $3",
        [permissionType, targetId, id],
      );
    }

    await db.query(
      "UPDATE screen_permissions SET route = $1, permission_type = $2, target_id = $3, is_default = $4 WHERE id = $5",
      [route, permissionType, targetId, isDefault, id],
    );
    revalidatePath("/dashboard/admin/permissions");
    return { success: true, message: "Permission updated successfully." };
  } catch (error) {
    console.error("Database Error:", error);
    return {
      success: false,
      message: "Database Error: Failed to update permission.",
    };
  }
}

export async function deleteScreenPermissionAction(
  id: string,
): Promise<DeleteResult> {
  return performDelete(
    "screen_permissions",
    id,
    "/dashboard/admin/permissions",
    "Screen Permission",
  );
}

// --- GOOGLE CALENDAR ACTIONS ---
type AddToCalendarResult = {
  success: boolean;
  message: string;
};

export async function addEventToGoogleCalendarAction(
  summary: string,
  startDate: string,
  endDate: string,
): Promise<AddToCalendarResult> {
  let userId: string | null = null;
  try {
    const authObj = await auth();
    userId = authObj?.userId || null;
  } catch {
    // ignore
  }
  if (!userId) {
    return {
      success: false,
      message: "You must be logged in to add events to Google Calendar.",
    };
  }

  try {
    const client = await clerkClient();
    const oauthTokens = await client.users.getUserOauthAccessToken(
      userId,
      "oauth_google",
    );
    const accessToken = oauthTokens?.data[0].token;

    if (!accessToken) {
      return {
        success: false,
        message: "Google account not connected or permission denied.",
      };
    }

    const event = {
      summary: summary,
      start: {
        date: startDate,
      },
      end: {
        date: endDate,
      },
    };

    const response = await fetch(
      "https://www.googleapis.com/calendar/v3/calendars/primary/events",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(event),
      },
    );

    if (response.ok) {
      return { success: true, message: "Event added to Google Calendar." };
    } else {
      const errorData = await response.json();
      console.error("Google Calendar API Error:", errorData);
      return {
        success: false,
        message:
          errorData.error.message || "Failed to add event to Google Calendar.",
      };
    }
  } catch (error) {
    console.error("Error adding event to Google Calendar:", error);
    const errorMessage =
      error instanceof Error ? error.message : "An unexpected error occurred.";
    if (errorMessage.includes("No matching token")) {
      return {
        success: false,
        message:
          "Could not find Google account connection. Please ensure you have signed in with Google.",
      };
    }
    return { success: false, message: `Error: ${errorMessage}` };
  }
}

export async function updateStatutorySettingsAction(
  prevState: FormState,
  formData: FormData
): Promise<FormState> {
  try {
    const pfEnabled = formData.get("pfEnabled") === "on" || formData.get("pfEnabled") === "true";
    const employeePfRate = parseFloat(formData.get("employeePfRate") as string) || 0;
    const employerPfRate = parseFloat(formData.get("employerPfRate") as string) || 0;
    const pfBasicWageCap = parseFloat(formData.get("pfBasicWageCap") as string) || 0;
    const calculateOnFullBasic = formData.get("calculateOnFullBasic") === "on" || formData.get("calculateOnFullBasic") === "true";

    const esiEnabled = formData.get("esiEnabled") === "on" || formData.get("esiEnabled") === "true";
    const employeeEsiRate = parseFloat(formData.get("employeeEsiRate") as string) || 0;
    const employerEsiRate = parseFloat(formData.get("employerEsiRate") as string) || 0;
    const esiGrossThreshold = parseFloat(formData.get("esiGrossThreshold") as string) || 0;

    const tdsEnabled = formData.get("tdsEnabled") === "on" || formData.get("tdsEnabled") === "true";
    const tdsMode = (formData.get("tdsMode") as "SLAB" | "FLAT") || "SLAB";
    const flatTdsRate = parseFloat(formData.get("flatTdsRate") as string) || 0;
    const standardDeductionAnnual = parseFloat(formData.get("standardDeductionAnnual") as string) || 0;

    const rawSlabs = formData.get("taxSlabsJson") as string;
    let taxSlabs = [
      { id: "slab-1", minIncome: 0, maxIncome: 300000, ratePercent: 0 },
      { id: "slab-2", minIncome: 300000, maxIncome: 600000, ratePercent: 5 },
      { id: "slab-3", minIncome: 600000, maxIncome: 900000, ratePercent: 10 },
      { id: "slab-4", minIncome: 900000, maxIncome: 1200000, ratePercent: 15 },
      { id: "slab-5", minIncome: 1200000, maxIncome: null, ratePercent: 20 },
    ];

    if (rawSlabs) {
      try {
        taxSlabs = JSON.parse(rawSlabs);
      } catch (e) {
        console.error("Error parsing tax slabs JSON:", e);
      }
    }

    const rules = {
      pfEnabled,
      employeePfRate,
      employerPfRate,
      pfBasicWageCap,
      calculateOnFullBasic,
      esiEnabled,
      employeeEsiRate,
      employerEsiRate,
      esiGrossThreshold,
      tdsEnabled,
      tdsMode,
      flatTdsRate,
      standardDeductionAnnual,
      taxSlabs,
    };

    await updateStatutorySettings(rules);
    revalidatePath("/dashboard/admin/payroll/statutory");
    revalidatePath("/dashboard/admin/payroll/run");
    revalidatePath("/dashboard/admin/payroll");

    return {
      success: true,
      message: "Statutory rules (PF, ESI/ESU, and TDS) successfully updated!",
    };
  } catch (err: any) {
    console.error("Error updating statutory settings action:", err);
    return {
      success: false,
      message: err.message || "Failed to update statutory rules.",
    };
  }
}

// --- BULK EMPLOYEE EXCEL UPLOAD ACTION ---

export type BulkEmployeeInputRow = {
  name: string;
  email: string;
  role?: string;
  department?: string;
  managerEmailOrId?: string;
  employeeId?: string;
  phoneNumber?: string;
  emergencyContactNumber?: string;
  bloodGroup?: string;
  defaultPassword?: string;
};

export type BulkImportResult = {
  success: boolean;
  message: string;
  totalProcessed: number;
  successCount: number;
  failedCount: number;
  importedEmployees: Array<{ name: string; email: string; defaultPassword: string; employeeId?: string }>;
  errors: Array<{ rowNumber: number; email?: string; name?: string; reason: string }>;
};

export async function bulkCreateEmployeesAction(
  rows: BulkEmployeeInputRow[]
): Promise<BulkImportResult> {
  if (!rows || !Array.isArray(rows) || rows.length === 0) {
    return {
      success: false,
      message: "No employee data provided for import.",
      totalProcessed: 0,
      successCount: 0,
      failedCount: 0,
      importedEmployees: [],
      errors: [{ rowNumber: 0, reason: "The uploaded file contains no valid rows." }],
    };
  }

  if (!db) {
    return {
      success: false,
      message: "Database connection unavailable.",
      totalProcessed: rows.length,
      successCount: 0,
      failedCount: rows.length,
      importedEmployees: [],
      errors: [{ rowNumber: 0, reason: "Database connection lost or unavailable." }],
    };
  }

  await ensurePasswordColumnExists();
  const client = await db.connect();

  const importedEmployees: Array<{ name: string; email: string; defaultPassword: string; employeeId?: string }> = [];
  const errors: Array<{ rowNumber: number; email?: string; name?: string; reason: string }> = [];

  try {
    const rolesRes = await client.query("SELECT id, name FROM roles");
    const deptsRes = await client.query("SELECT id, name FROM departments");
    const empsRes = await client.query("SELECT id, name, email, employee_id FROM employees");

    const rolesMap = new Map<string, string>();
    rolesRes.rows.forEach((r) => {
      rolesMap.set(r.name.toLowerCase(), r.id);
      rolesMap.set(r.id, r.id);
    });

    const deptsMap = new Map<string, string>();
    deptsRes.rows.forEach((d) => {
      deptsMap.set(d.name.toLowerCase(), d.id);
      deptsMap.set(d.id, d.id);
    });

    const defaultRoleId = rolesRes.rows[0]?.id || "";
    const defaultDeptId = deptsRes.rows[0]?.id || "";

    const empLookups = new Map<string, string>();
    empsRes.rows.forEach((e) => {
      empLookups.set(e.id.toLowerCase(), e.id);
      if (e.email) empLookups.set(e.email.toLowerCase(), e.id);
      if (e.employee_id) empLookups.set(e.employee_id.toLowerCase(), e.id);
    });

    const currentYear = new Date().getFullYear();

    for (let i = 0; i < rows.length; i++) {
      const rowNum = i + 1;
      const row = rows[i];
      const name = (row.name || "").trim();
      const email = (row.email || "").trim().toLowerCase();

      if (!name || name.length < 2) {
        errors.push({ rowNumber: rowNum, email, name, reason: "Full Name is required (minimum 2 characters)." });
        continue;
      }

      if (!email || !email.includes("@")) {
        errors.push({ rowNumber: rowNum, email, name, reason: "Invalid or missing email address." });
        continue;
      }

      if (empLookups.has(email)) {
        errors.push({ rowNumber: rowNum, email, name, reason: `An employee with email "${email}" already exists.` });
        continue;
      }

      const rawEmpId = (row.employeeId || "").trim();
      if (rawEmpId && empLookups.has(rawEmpId.toLowerCase())) {
        errors.push({ rowNumber: rowNum, email, name, reason: `Employee ID "${rawEmpId}" already exists.` });
        continue;
      }

      // Match Role
      let roleId = defaultRoleId;
      const roleSearch = (row.role || "").trim().toLowerCase();
      if (roleSearch && rolesMap.has(roleSearch)) {
        roleId = rolesMap.get(roleSearch)!;
      }

      // Match Department
      let deptId = defaultDeptId;
      const deptSearch = (row.department || "").trim().toLowerCase();
      if (deptSearch && deptsMap.has(deptSearch)) {
        deptId = deptsMap.get(deptSearch)!;
      }

      // Match Manager
      let managerId: string | null = null;
      const mgrSearch = (row.managerEmailOrId || "").trim().toLowerCase();
      if (mgrSearch && empLookups.has(mgrSearch)) {
        managerId = empLookups.get(mgrSearch)!;
      }

      // Default password handling
      const rawPassword = (row.defaultPassword || "").trim() || `Welcome#${Math.random().toString(36).substring(2, 6)}`;
      const hashedPassword = await hashPassword(rawPassword);

      const userId = `user_${Date.now()}_${i}_${Math.random().toString(36).substring(2, 6)}`;
      const empCode = rawEmpId || null;
      const avatarUrl = `https://placehold.co/100x100.png`;

      try {
        await client.query("BEGIN");

        await client.query(
          `INSERT INTO employees (id, name, email, avatar_url, role_id, department_id, manager_id, leave_history, employee_id, phone_number, emergency_contact_number, blood_group, password)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
          [
            userId,
            name,
            email,
            avatarUrl,
            roleId,
            deptId,
            managerId,
            "",
            empCode,
            row.phoneNumber || null,
            row.emergencyContactNumber || null,
            row.bloodGroup || null,
            hashedPassword,
          ]
        );

        // Populate initial leave balances
        const policiesRes = await client.query(
          "SELECT leave_type_id, days_allowed FROM leave_policies WHERE role_id = $1",
          [roleId]
        );
        for (const policy of policiesRes.rows) {
          await client.query(
            "INSERT INTO leave_balances (employee_id, leave_type_id, balance, year) VALUES ($1, $2, $3, $4)",
            [userId, policy.leave_type_id, policy.days_allowed, currentYear]
          );
        }

        await client.query("COMMIT");

        empLookups.set(email, userId);
        empLookups.set(userId, userId);
        if (empCode) empLookups.set(empCode.toLowerCase(), userId);

        importedEmployees.push({
          name,
          email,
          defaultPassword: rawPassword,
          employeeId: empCode || undefined,
        });

        // Trigger welcome email dispatch asynchronously
        const matchedRoleName = rolesRes.rows.find(r => r.id === roleId)?.name || null;
        const matchedDeptName = deptsRes.rows.find(d => d.id === deptId)?.name || null;
        sendEmployeeOnboardingEmail({
          name,
          email,
          password: rawPassword,
          employeeId: empCode,
          roleName: matchedRoleName,
          departmentName: matchedDeptName,
        }).catch((e) => console.error(`Email dispatch error for ${email}:`, e));

      } catch (err: any) {
        await client.query("ROLLBACK");
        console.error(`Error importing row ${rowNum} (${email}):`, err);
        errors.push({ rowNumber: rowNum, email, name, reason: err.message || "Database insert failed." });
      }
    }

    revalidatePath("/dashboard/admin/employees");
    revalidatePath("/dashboard");

    return {
      success: importedEmployees.length > 0,
      message: `Successfully imported ${importedEmployees.length} employee(s). ${errors.length > 0 ? `${errors.length} failed/skipped.` : ""}`,
      totalProcessed: rows.length,
      successCount: importedEmployees.length,
      failedCount: errors.length,
      importedEmployees,
      errors,
    };
  } finally {
    client.release();
  }
}

// --- ADMIN RESET PASSWORD ACTION ---

export async function resetEmployeePasswordAction({
  employeeId,
  customPassword,
  sendEmail = true,
}: {
  employeeId: string;
  customPassword?: string;
  sendEmail?: boolean;
}): Promise<{ success: boolean; message: string; newPassword?: string }> {
  if (!employeeId) {
    return { success: false, message: "Employee ID is required." };
  }

  if (!db) {
    return { success: false, message: "Database connection unavailable." };
  }

  try {
    await ensurePasswordColumnExists();

    const empRes = await db.query(
      "SELECT id, name, email FROM employees WHERE id = $1",
      [employeeId]
    );

    if (empRes.rows.length === 0) {
      return { success: false, message: "Employee not found." };
    }

    const emp = empRes.rows[0];
    const newPassword = (customPassword || "").trim() || `Pass#${Math.random().toString(36).substring(2, 8)}`;
    const hashedPassword = await hashPassword(newPassword);

    await db.query("UPDATE employees SET password = $1 WHERE id = $2", [hashedPassword, employeeId]);

    if (sendEmail && emp.email) {
      try {
        await sendPasswordResetEmail({
          name: emp.name,
          email: emp.email,
          newPassword,
        });
      } catch (err) {
        console.error("Password reset email dispatch error:", err);
      }
    }

    revalidatePath("/dashboard/admin/employees");
    revalidatePath("/dashboard");

    return {
      success: true,
      message: `Password reset successfully for ${emp.name}. An email with the new password has been sent to ${emp.email}.`,
      newPassword,
    };
  } catch (err: any) {
    console.error("Reset password action error:", err);
    return { success: false, message: err.message || "Failed to reset employee password." };
  }
}


