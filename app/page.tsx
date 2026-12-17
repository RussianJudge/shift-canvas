import { redirect } from "next/navigation";

import { getAppSession, getSessionHomePath } from "@/lib/auth";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  const session = await getAppSession();

  redirect(session ? getSessionHomePath() : "/sign-in");
}
