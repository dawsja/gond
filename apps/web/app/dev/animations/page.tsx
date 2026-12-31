import { notFound } from "next/navigation";
import { Gallery } from "./gallery";

export const metadata = { title: "Thinking animations" };

export default function AnimationsPage() {
  if (process.env.NODE_ENV !== "development") notFound();
  return <Gallery />;
}
