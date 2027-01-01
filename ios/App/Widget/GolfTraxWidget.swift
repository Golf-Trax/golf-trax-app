import SwiftUI
import WidgetKit

/// A complication that opens the app. It shows nothing that changes, so it never needs
/// refreshing and costs no battery.
@main
struct GolfTraxWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "app.golftrax.open", provider: Provider()) { _ in
            ComplicationView()
        }
        .configurationDisplayName("GolfTrax")
        .description("Opens your scorecard.")
        .supportedFamilies([.accessoryCircular, .accessoryCorner, .accessoryInline, .accessoryRectangular])
    }
}

struct OpenEntry: TimelineEntry {
    let date: Date
}

struct Provider: TimelineProvider {
    func placeholder(in context: Context) -> OpenEntry {
        OpenEntry(date: .now)
    }

    func getSnapshot(in context: Context, completion: @escaping (OpenEntry) -> Void) {
        completion(OpenEntry(date: .now))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<OpenEntry>) -> Void) {
        completion(Timeline(entries: [OpenEntry(date: .now)], policy: .never))
    }
}

struct ComplicationView: View {
    @Environment(\.widgetFamily) private var family

    var body: some View {
        content
            .containerBackground(for: .widget) { Color.clear }
            .accessibilityLabel("GolfTrax, open scorecard")
    }

    @ViewBuilder private var content: some View {
        switch family {
        case .accessoryInline, .accessoryRectangular:
            Label("Scorecard", systemImage: "figure.golf")
        default:
            ZStack {
                AccessoryWidgetBackground()
                Image(systemName: "figure.golf").font(.title3)
            }
        }
    }
}
