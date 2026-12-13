from graph import build_graph
from langchain_core.messages import HumanMessage
from langgraph.checkpoint.memory import MemorySaver


if __name__ == "__main__":
    graph = build_graph(MemorySaver())
    config = {"configurable": {"thread_id": "test-1"}}
    result = graph.invoke(
        {"messages": [HumanMessage(content="Glebe 这个郊区的教育水平怎么样？")]},
        config,
    )
    print(result["messages"][-1].content)
