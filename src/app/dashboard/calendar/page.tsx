import { CompanyCalendar } from "@/components/app/company-calendar";
import { CreateHolidayDialog } from "@/components/app/create-holiday-dialog";
import { HolidaysTable } from "@/components/app/holidays-table";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { getAllLeaveRequests, getHolidays, getAppUser } from "@/lib/data";
import { getAuthenticatedUserId } from "@/lib/auth";
import { redirect } from "next/navigation";

export default async function CalendarPage() {
  const currentYear = new Date().getFullYear();
  let userId: string | null = null;
  try {
    userId = await getAuthenticatedUserId();
  } catch {
    // ignore
  }

  if (!userId) {
    redirect('/login');
  }

  const holidayYears = Array.from({ length: 6 }, (_, index) => currentYear + index);
  const [approvedLeaves, holidayLists, user] = await Promise.all([
    getAllLeaveRequests("Approved"),
    Promise.all(holidayYears.map((year) => getHolidays(year))),
    getAppUser(userId),
  ]);
  const holidays = holidayLists.flat();

  const isAdmin = user?.roleName === "Administrator";

  return (
    <div className="space-y-6">
      <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl md:text-3xl font-bold tracking-tight font-headline">
            Company Calendar
          </h1>
          <p className="text-muted-foreground">
            Browse company holidays and approved employee leaves, including upcoming years.
          </p>
        </div>
        {isAdmin && <CreateHolidayDialog />}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle>Company Calendar</CardTitle>
            <CardDescription>
              Use the calendar controls to browse dates across the upcoming years.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <CompanyCalendar
              approvedLeaves={approvedLeaves}
              holidays={holidays}
            />
          </CardContent>
        </Card>

        {isAdmin && (
          <Card>
            <CardHeader>
              <CardTitle>Manage Holidays</CardTitle>
              <CardDescription>
                Add or remove holidays for this year and upcoming years.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <HolidaysTable holidays={holidays} />
            </CardContent>
          </Card>
        )}
      </div>
    </div>
  );
}
